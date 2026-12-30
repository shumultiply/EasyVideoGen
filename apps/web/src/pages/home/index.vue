<template>
  <div ref="homeScroll" class="homeLanding homeScroll" :class="{ 'no-motion': reducedMotion }">
    <header class="home-bar">
      <div class="hb-brand">
        <img :src="logoUrl" width="38" height="38" alt="EasyVideoGen" />
        <div class="hb-name">EasyVideoGen</div>
      </div>
      <div class="hb-right">
        <button type="button" class="hb-link" @click="scrollToProjects">项目列表</button>
        <span class="hb-div" aria-hidden="true" />
        <button type="button" class="icon-btn" aria-label="设置" title="设置" @click="settingsVisible = true">
          <icon-settings :size="18" aria-hidden="true" />
        </button>
        <div ref="themeWrap" class="theme-wrap" :class="{ open: themeMenuOpen }">
          <button
            type="button"
            class="hb-theme"
            :class="{ on: themeMenuOpen }"
            aria-haspopup="menu"
            :aria-expanded="themeMenuOpen"
            title="切换主题"
            @click.stop="themeMenuOpen = !themeMenuOpen">
            切换主题
            <icon-chevron-down :size="13" aria-hidden="true" />
          </button>
          <div v-show="themeMenuOpen" class="theme-menu" role="menu" aria-label="外观主题">
            <div class="tm-head">外观主题</div>
            <button
              type="button"
              class="tm-item"
              :class="{ on: uiSettings.theme === 'light' }"
              role="menuitemradio"
              :aria-checked="uiSettings.theme === 'light'"
              @click="setTheme('light')">
              <span class="tm-swatch sw-crimson" />
              <span class="tm-txt"><b>默认星红主题色</b><small>品牌默认 · 暖红天空</small></span>
              <icon-check class="tm-check" :size="16" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="tm-item"
              :class="{ on: uiSettings.theme === 'dark' }"
              role="menuitemradio"
              :aria-checked="uiSettings.theme === 'dark'"
              @click="setTheme('dark')">
              <span class="tm-swatch sw-dark" />
              <span class="tm-txt"><b>深色模式</b><small>中性黑底 · 低光护眼</small></span>
              <icon-check class="tm-check" :size="16" aria-hidden="true" />
            </button>
            <div class="tm-soon"><span>更多主题即将上线，敬请期待</span></div>
          </div>
        </div>
      </div>
    </header>

    <section class="hp-intro">
      <div class="hp-sky">
        <div class="hp-cloud">
          <span
            v-for="(tag, index) in flipTags"
            :key="index"
            class="ftag"
            :class="{ ghost: tag.ghost, tiny: tag.tiny, 'hp-tag-hide': tag.hide }"
            :style="{ '--x': tag.x, '--y': tag.y, '--r': tag.r }">
            <span class="f-in">
              <span class="f-front"><b>#</b>{{ tag.front }}</span>
              <span class="f-back"><span class="fk">✦</span>{{ tag.back }}</span>
            </span>
          </span>
          <span
            v-for="(star, index) in starCluster"
            :key="`star-${index}`"
            class="star-emoji"
            :class="{ far: star.far }"
            role="img"
            :aria-label="star.label"
            :style="{
              '--x': star.x, '--y': star.y, '--s': star.s, '--r': star.r,
              '--sd': star.sd, '--sdel': star.sdel,
            }">
            <span class="s-flip">
              <i class="s-face s-front"><img :src="star.face" alt="" /></i>
              <i class="s-face s-back"><img :src="star.flip" alt="" /></i>
            </span>
          </span>
        </div>
        <div
          ref="hpPull"
          class="hp-pull"
          role="group"
          aria-label="下拉牵引线进入创作区"
          :class="{ dragging: pullDragging, ready: pullReady, entering: pullEntering }"
          :style="{ '--pull': `${pullOffset}px` }">
          <div class="hp-pull-line" />
          <div class="hp-pull-hit" />
          <button type="button" class="hp-pull-handle" aria-label="下拉这条线，进入创作区" @keydown.down.prevent="scrollToCreate" />
          <span class="hp-pull-hint">{{ pullHint }}</span>
        </div>
      </div>
      <div class="hp-brandname">EasyVideoGen</div>
      <div class="hp-copy">
        <h1 class="hp-title">灵感遍地，<em>成片却很难</em>？</h1>
        <p class="hp-desc">剧本、分镜、角色、镜头、字幕散落在不同工具里，改一版要来回切换十几次。EasyVideoGen 把对话、画布与时间轴收进同一张工作台：一句话起步，节点自动生长，拖动卡片就能调整结构，成片一键导出。</p>
      </div>
      <button type="button" class="hp-slide" aria-label="下拉牵引线进入创作区" @click="scrollToCreate">
        <span>下拉这条线，进入创作</span>
        <icon-chevron-down :size="16" aria-hidden="true" />
      </button>
    </section>

    <div id="create" ref="createSection" class="home" :class="{ in: homeInView }">
      <div class="home-hero rv" style="--d: 0">
        <img class="home-logo" :src="logoUrl" width="92" height="92" alt="EasyVideoGen" />
        <div class="home-eyebrow"><i />EASYVIDEOGEN · AI VIDEO STUDIO<i /></div>
        <h1 class="hero">从一句话，<em>排成一部片</em></h1>
        <p class="hero-sub">剧本、分镜、角色与成片放进同一张画布——对话式创作，节点式编排，时间轴收尾。</p>
      </div>

      <div class="home-hero rv" style="--d: 1">
        <Card
          class="composer composer-card-shell"
          :class="{ draggingAttachments }"
          shadow="never"
          @dragenter.capture="dragEnterAttachments"
          @dragover.capture="dragOverAttachments"
          @dragleave.capture="dragLeaveAttachments"
          @drop.capture="dropAttachments">
          <div v-if="draggingAttachments" class="attachmentDropOverlay" role="status" aria-live="polite">
            <icon-paperclip :size="20" aria-hidden="true" />
            <strong>松开添加附件</strong>
            <span>图片、视频、文档或代码文件</span>
          </div>
          <div class="composer-head">
            <span class="lbl"><icon-sparkles :size="16" aria-hidden="true" />开始创作</span>
          </div>
          <input ref="attachmentInput" type="file" :accept="attachmentAccept" multiple hidden :disabled="creating || opening" @change="selectAttachments" />
          <attachmentList
            v-if="promptAttachments.length"
            class="promptAttachments"
            :attachments="promptAttachments"
            removable
            restorable
            :disabled="creating || opening"
            @remove="promptAttachments.splice($event, 1)"
            @restore="restoreAttachment" />
          <Input
            ref="promptInput"
            v-model="prompt"
            type="textarea"
            :rows="3"
            resize="none"
            :disabled="creating || opening"
            :placeholder="promptPlaceholder"
            aria-label="创作描述"
            @paste.capture="pasteAttachments" />
          <template #footer>
            <div class="composer-foot">
              <el-button
                class="tool-chip unattendedButton"
                :class="{ active: unattended }"
                text
                :disabled="creating || opening"
                :aria-pressed="unattended"
                :aria-label="translate(unattended ? '关闭无人值守' : '开启无人值守')"
                :title="unattended ? '无人值守已开启：自动采用推荐、自动确认常规生成与最终 Prompt，并按你当前有效的要求自动推进；遇到必须人工确认或硬阻断时会停下。点击关闭' : '开启无人值守：在你当前有效的要求范围内自动完成常规选择与最终 Prompt，仍受条数上限、缺失素材、外部认证等硬阻断'"
                @click="unattended = !unattended">
                <icon-robot :size="15" aria-hidden="true" />
                <span>{{ translate("无人值守") }}</span>
              </el-button>
              <el-button class="tool-chip attachmentButton" text :disabled="creating || opening" aria-label="上传附件" title="上传附件" @click="attachmentInput?.click()">
                <icon-paperclip :size="15" aria-hidden="true" />
                上传附件
              </el-button>
              <modelPopover v-model="selectedModel" v-model:reasoningEffort="reasoningEffort" media :disabled="creating || opening" triggerLabel="模型配置" />
              <videoSettingsPopover v-model="videoSettings" :directory="workspaceDirectory" :unattended="unattended" :disabled="creating || opening" />
              <workspacePicker ref="promptWorkspacePicker" v-model="workspaceDirectory" :disabled="creating || opening" triggerLabel="工作区" />
              <el-button
                class="send-btn"
                type="primary"
                :loading="creating"
                :disabled="creating || opening"
                :aria-label="workspaceDirectory ? '发送' : '选择工作目录'"
                @click="workspaceDirectory ? createProject() : promptWorkspacePicker?.chooseDirectory()">
                <icon-arrow-up v-if="workspaceDirectory" :size="19" aria-hidden="true" />
                <icon-folder v-else :size="19" aria-hidden="true" />
              </el-button>
            </div>
            <p v-if="!workspaceDirectory" class="workspaceHint" role="status">{{ translate("请先选择项目保存目录") }}</p>
          </template>
        </Card>
      </div>

      <div ref="projectDivider" class="home-divider rv" style="--d: 2">
        <span class="line" />
        <span class="split-label"><i />项目列表 <b>{{ String(sortedProjects.length).padStart(2, '0') }}</b></span>
        <span class="line" />
      </div>

      <div class="proj-tools rv" style="--d: 3">
        <span class="spacer" />
        <el-dropdown trigger="click" :disabled="creating || opening" @command="importProject">
          <el-button class="btn btn-ghost" text :disabled="creating || opening">
            <icon-folder-open :size="15" aria-hidden="true" />
            导入项目
          </el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="folder" :icon="IconFolderDown">导入文件夹</el-dropdown-item>
              <el-dropdown-item command="zip" :icon="IconFileZip">导入项目包 (.zip)</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button class="btn btn-ghost" text :disabled="creating || opening" @click="createProject(false)">
          <icon-folder-plus :size="15" aria-hidden="true" />
          添加项目
        </el-button>
        <el-button text circle :icon="sortDescending ? IconSortDescending : IconSortAscending" :aria-label="sortDescending ? '按时间降序' : '按时间升序'" @click="sortDescending = !sortDescending" />
        <div class="seg" role="group" aria-label="项目排列方式">
          <button type="button" :class="{ on: viewMode === 'grid' }" title="网格视图" :aria-pressed="viewMode === 'grid'" @click="viewMode = 'grid'">
            <icon-layout-grid :size="15" aria-hidden="true" />
          </button>
          <button type="button" :class="{ on: viewMode === 'list' }" title="竖向列表" :aria-pressed="viewMode === 'list'" @click="viewMode = 'list'">
            <icon-list :size="15" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div v-if="sortedProjects.length" class="proj-grid rv" :class="{ list: viewMode === 'list' }" style="--d: 4">
        <article
          v-for="project in sortedProjects"
          :key="project.directory"
          class="proj"
          :tabindex="creating || opening ? -1 : 0"
          role="button"
          :aria-label="`打开项目 ${project.name}`"
          @click="openProject(project)"
          @keydown.enter="openProject(project)">
          <div class="proj-top">
            <div class="proj-ico"><icon-folder :size="18" aria-hidden="true" /></div>
            <div style="min-width: 0">
              <div class="proj-name">{{ project.name }}</div>
              <div class="proj-path" :title="project.directory">{{ project.directory }}</div>
            </div>
          </div>
          <div class="proj-meta">
            <span class="proj-time">最近打开 {{ new Date(project.lastOpenedAt).toLocaleString(locale, { hour12: false }) }}</span>
          </div>
          <div class="proj-actions">
            <el-button text :icon="IconPackageExport" :loading="exportingDirectory === project.directory" :disabled="creating || opening || !!exportingDirectory" :aria-label="`导出项目 ${project.name}`" title="导出项目" @click.stop="exportProject(project)" />
            <el-button text :icon="IconEdit" :disabled="creating || opening || exportingDirectory === project.directory" :aria-label="`重命名项目 ${project.name}`" title="重命名" @click.stop="renameProject(project)" />
            <el-button text type="warning" :icon="IconFolderMinus" :disabled="creating || opening || exportingDirectory === project.directory" :aria-label="`移除项目 ${project.name}`" title="从列表移除，不删除文件" @click.stop="workspaceStore.removeProject(project.directory)" />
          </div>
        </article>
      </div>
      <emptyState v-else class="rv" style="--d: 4" />
    </div>

    <footer class="home-footer">v{{ appVersion }}</footer>

    <settings v-model="settingsVisible" />
    <workspacePicker ref="relocationPicker" hideTrigger />
    <input ref="archiveInput" type="file" accept=".zip,application/zip,application/x-zip-compressed" hidden :disabled="creating || opening" @change="selectProjectArchive" />
  </div>
</template>

<script setup lang="ts">
import "@/assets/easyvideogen-ui.css";
import { locale, translate } from "@easyvideogen/i18n/vue";
import axios from "axios";
import { storeToRefs } from "pinia";
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { preloadWorkspace } from "@/router";
import { ElMessage, ElMessageBox, ElCard as Card, ElInput as Input, type InputInstance } from "element-plus";
import { getReadableFileMimeType, readableFileAccept } from "@easyvideogen/server/documentFormats";
import {
  IconSettings,
  IconArrowUp,
  IconLayoutGrid,
  IconList,
  IconSortDescending,
  IconSortAscending,
  IconFolder,
  IconEdit,
  IconFolderMinus,
  IconFolderPlus,
  IconFolderOpen,
  IconPaperclip,
  IconFolderDown,
  IconFileZip,
  IconPackageExport,
  IconRobot,
  IconChevronDown,
  IconCheck,
  IconSparkles,
} from "@tabler/icons-vue";
import starHappy from "@easyvideogen/assets/emoji/star-happy.png";
import starSurprised from "@easyvideogen/assets/emoji/star-surprised.png";
import starShy from "@easyvideogen/assets/emoji/star-shy.png";
import starWink from "@easyvideogen/assets/emoji/star-wink.png";
import starAngry from "@easyvideogen/assets/emoji/star-angry.png";
import starCry from "@easyvideogen/assets/emoji/star-cry.png";
import starSleepy from "@easyvideogen/assets/emoji/star-sleepy.png";
import starShock from "@easyvideogen/assets/emoji/star-shock.png";
import flipPlay from "@easyvideogen/assets/emoji/flip-play.png";
import flipCamera from "@easyvideogen/assets/emoji/flip-camera.png";
import flipChat from "@easyvideogen/assets/emoji/flip-chat.png";
import flipDownload from "@easyvideogen/assets/emoji/flip-download.png";
import flipHeart from "@easyvideogen/assets/emoji/flip-heart.png";
import flipLike from "@easyvideogen/assets/emoji/flip-like.png";
import flipArrow from "@easyvideogen/assets/emoji/flip-arrow.png";
import flipSprite from "@easyvideogen/assets/emoji/flip-sprite.png";
import modelPopover from "@/components/modelPopover.vue";
import videoSettingsPopover from "./videoSettingsPopover.vue";
import attachmentList from "@/components/agent/attachmentList.vue";
import { createPastedTextFile, readTextAttachment } from "@/components/agent/textAttachments";
import type { AgentAttachment } from "@/components/agent/types";
import logoUrl from "@easyvideogen/assets/logo.png";
import { uiSettings, updateUiSettings } from "@/stores/settings";
import { pendingCanvasModeForSend, useWorkspaceStore, type Project } from "@/stores/workspace";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import saveFile from "@/lib/saveFile";
import settings from "@/components/settings/index.vue";
import workspacePicker from "./workspacePicker.vue";
import emptyState from "./emptyState.vue";
import { homeSectionInView } from "./homeReveal";
import { DEFAULT_VIDEO_SETTINGS, normalizeVideoSettings, type VideoSettings } from "@easyvideogen/node-shared/videoSettings";

const flipTags: ReadonlyArray<{
  x: string; y: string; r: string; front: string; back: string;
  ghost?: boolean; tiny?: boolean; hide?: boolean;
}> = [
  { x: "3%", y: "16%", r: "-7deg", front: "素材散落各处", back: "全都收进一处" },
  { x: "20%", y: "4%", r: "-6deg", front: "剧本反复修改", back: "改稿不再乱" },
  { x: "55%", y: "6%", r: "-3deg", front: "角色前后不一致", back: "角色永远在线" },
  { x: "79%", y: "18%", r: "-8deg", front: "字幕对不上口型", back: "口型级对轴" },
  { x: "40%", y: "23%", r: "-2deg", front: "分镜画到手软", back: "自动拆分镜" },
  { x: "11%", y: "35%", r: "4deg", front: "镜头语言难统一", back: "风格全片一致" },
  { x: "60%", y: "34%", r: "3deg", front: "导出排队等半天", back: "云端直出" },
  { x: "82%", y: "41%", r: "-7deg", front: "古装短剧工作流", back: "短剧专用流" },
  { x: "29%", y: "47%", r: "-3deg", front: "一句话成片", back: "真·一句话", hide: true },
  { x: "-1%", y: "53%", r: "5deg", front: "自动拆分镜", back: "节点自己长", ghost: true, tiny: true },
  { x: "18%", y: "63%", r: "-3deg", front: "9:16 竖屏适配", back: "竖屏全适配", ghost: true, tiny: true },
  { x: "39%", y: "61%", r: "2deg", front: "AI 配音配乐", back: "千人千声", ghost: true, tiny: true },
  { x: "69%", y: "62%", r: "-2deg", front: "一键导出成片", back: "成片一键出", ghost: true, tiny: true },
  { x: "88%", y: "56%", r: "3deg", front: "视频提示词", back: "词到片到", ghost: true, tiny: true },
] as const;

const starCluster = [
  { label: "happy", far: true, x: "4%", y: "68%", s: "38px", r: "-9deg", sd: "8.4s", sdel: "-2.6s", face: starHappy, flip: flipPlay },
  { label: "surprised", far: false, x: "16%", y: "8%", s: "44px", r: "8deg", sd: "7.2s", sdel: "-0.7s", face: starSurprised, flip: flipCamera },
  { label: "shy", far: true, x: "24%", y: "50%", s: "34px", r: "-5deg", sd: "9.0s", sdel: "-3.4s", face: starShy, flip: flipChat },
  { label: "wink", far: false, x: "36%", y: "4%", s: "56px", r: "10deg", sd: "7.8s", sdel: "-1.8s", face: starWink, flip: flipDownload },
  { label: "angry", far: true, x: "57%", y: "70%", s: "42px", r: "-7deg", sd: "8.8s", sdel: "-4.2s", face: starAngry, flip: flipHeart },
  { label: "cry", far: false, x: "69%", y: "6%", s: "60px", r: "6deg", sd: "7.0s", sdel: "-2.9s", face: starCry, flip: flipLike },
  { label: "sleepy", far: true, x: "76%", y: "30%", s: "38px", r: "-6deg", sd: "9.4s", sdel: "-1.2s", face: starSleepy, flip: flipArrow },
  { label: "shock", far: false, x: "93%", y: "72%", s: "48px", r: "9deg", sd: "8.0s", sdel: "-3.7s", face: starShock, flip: flipSprite },
];

const appVersion = import.meta.env.appVersion ?? "";
const settingsVisible = ref(false);
// ACT: 模型选择器里的“模型设置”复用首页已有设置对话框，不新增设置路由。
provide("openSettings", () => { settingsVisible.value = true; });
const themeMenuOpen = ref(false);
const themeWrap = ref<HTMLElement>();
const homeScroll = ref<HTMLElement>();
const createSection = ref<HTMLElement>();
const projectDivider = ref<HTMLElement>();
const hpPull = ref<HTMLElement>();
const homeInView = ref(false);
const reducedMotion = ref(typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

const pullDragging = ref(false);
const pullReady = ref(false);
const pullEntering = ref(false);
const pullOffset = ref(0);
const pullHint = ref("下拉进入创作");
const PULL_MAX = 48;
const PULL_THRESHOLD = 28;

const router = useRouter();
const pageLifetime = new AbortController();
const creating = ref(false);
const opening = ref(false);
const exportingDirectory = ref("");
const promptWorkspacePicker = ref<InstanceType<typeof workspacePicker>>();
const relocationPicker = ref<InstanceType<typeof workspacePicker>>();
const prompt = ref("");
const promptInput = ref<InputInstance>();
const promptAttachments = ref<AgentAttachment[]>([]);
const attachmentInput = ref<HTMLInputElement>();
const archiveInput = ref<HTMLInputElement>();
const archiveDirectory = ref("");
const attachmentAccept = `image/*,video/*,${readableFileAccept}`;
const draggingAttachments = ref(false);
let attachmentDragDepth = 0;
const workspaceStore = useWorkspaceStore();
const { project, projectList } = storeToRefs(workspaceStore);
const workspaceDirectory = ref(project.value?.directory ?? "");
const promptPlaceholder = "从一句话开始，搭建你的创作工作流";

function setTheme(theme: "light" | "dark") {
  updateUiSettings({ theme });
  themeMenuOpen.value = false;
}

function onDocumentClick(event: MouseEvent) {
  if (!themeMenuOpen.value) return;
  const target = event.target;
  if (themeWrap.value && target instanceof Node && !themeWrap.value.contains(target)) themeMenuOpen.value = false;
}

function slideTo(target: HTMLElement | undefined, padding = 88) {
  const scroller = homeScroll.value;
  if (!scroller || !target) return;
  const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - padding;
  scroller.scrollTo({ top: Math.max(0, top), behavior: reducedMotion.value ? "auto" : "smooth" });
}

function scrollToCreate() {
  homeInView.value = true;
  slideTo(createSection.value, 88);
}

function scrollToProjects() {
  homeInView.value = true;
  slideTo(projectDivider.value ?? createSection.value, 88);
}

function setupPullCord() {
  const pull = hpPull.value;
  if (!pull) return;

  let startY = 0;
  let moved = false;

  const setPull = (value: number) => {
    pullOffset.value = Math.max(0, Math.min(PULL_MAX, value));
  };

  const reset = () => {
    pullEntering.value = false;
    pullReady.value = false;
    pullDragging.value = false;
    pullOffset.value = 0;
    pullHint.value = "下拉进入创作";
  };

  const enter = () => {
    pullEntering.value = true;
    pullOffset.value = PULL_MAX;
    window.setTimeout(() => {
      homeInView.value = true;
      scrollToCreate();
    }, 110);
    window.setTimeout(() => {
      reset();
      homeInView.value = true;
    }, 950);
  };

  const onMove = (event: PointerEvent) => {
    if (!pullDragging.value) return;
    const delta = event.clientY - startY;
    if (Math.abs(delta) > 3) moved = true;
    setPull(delta);
    const ready = pullOffset.value >= PULL_THRESHOLD;
    pullReady.value = ready;
    pullHint.value = ready ? "松手，进入创作" : "下拉进入创作";
  };

  const onUp = () => {
    if (!pullDragging.value) return;
    pullDragging.value = false;
    if (pullOffset.value >= PULL_THRESHOLD || !moved) enter();
    else reset();
  };

  pull.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    pullDragging.value = true;
    startY = event.clientY;
    moved = false;
    setPull(0);
  });
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);

  return () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  };
}

let teardownPull: (() => void) | undefined;
let homeObserver: IntersectionObserver | undefined;

onMounted(() => {
  document.addEventListener("click", onDocumentClick);
  window.addEventListener("dragend", clearAttachmentDrag, true);
  window.addEventListener("drop", clearAttachmentDrag, true);
  window.addEventListener("blur", clearAttachmentDrag);
  teardownPull = setupPullCord();

  const home = createSection.value;
  if (home) {
    homeObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) homeInView.value = homeSectionInView(entry);
    }, { root: homeScroll.value ?? null, threshold: [0, 0.18, 0.5, 1] });
    homeObserver.observe(home);
  }

  const preload = () => { void preloadWorkspace().catch(() => {}); };
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(preload, { timeout: 3000 });
  else window.setTimeout(preload, 1200);
});

onUnmounted(() => {
  document.removeEventListener("click", onDocumentClick);
  pageLifetime.abort();
  teardownPull?.();
  homeObserver?.disconnect();
  window.removeEventListener("dragend", clearAttachmentDrag, true);
  window.removeEventListener("drop", clearAttachmentDrag, true);
  window.removeEventListener("blur", clearAttachmentDrag);
});

watch([creating, opening], ([creating, opening]) => {
  if (creating || opening) clearAttachmentDrag();
}, { flush: "sync" });

const selectedModel = ref("");
const reasoningEffort = ref("");
const unattended = ref(false);
const videoSettings = ref<VideoSettings>(normalizeVideoSettings(DEFAULT_VIDEO_SETTINGS));
// ACT: 首页打开的旧工程也要保存当前视频设置；只有用户改过设置才写回，避免用默认值覆盖该工程原有设置。
function videoSettingsKey(value: VideoSettings) {
  return JSON.stringify(normalizeVideoSettings(value));
}
let homeVideoSettingsBaseline = videoSettingsKey(videoSettings.value);
function storeHomeVideoSettings(directory: string) {
  workspaceStore.setVideoSettings(directory, videoSettings.value);
  homeVideoSettingsBaseline = videoSettingsKey(videoSettings.value);
}
function homeVideoSettingsChanged() {
  return videoSettingsKey(videoSettings.value) !== homeVideoSettingsBaseline;
}
watch(workspaceDirectory, directory => {
  const saved = projectList.value.find(item => item.directory === directory)?.videoSettings;
  videoSettings.value = normalizeVideoSettings(saved ?? DEFAULT_VIDEO_SETTINGS);
  homeVideoSettingsBaseline = videoSettingsKey(videoSettings.value);
}, { immediate: true });
const sortDescending = ref(true);
const viewMode = ref<"grid" | "list">("grid");
const sortedProjects = computed(() => [...projectList.value].sort((left, right) =>
  sortDescending.value ? right.lastOpenedAt - left.lastOpenedAt : left.lastOpenedAt - right.lastOpenedAt
));

function pasteAttachments(event: ClipboardEvent) {
  if (creating.value || opening.value) return;
  try {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) {
      const file = createPastedTextFile(event.clipboardData?.getData("text/plain") ?? "");
      if (file) files.push(file);
    }
    if (!files.length) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    addAttachments(files);
  } catch (error) {
    event.preventDefault();
    event.stopImmediatePropagation();
    ElMessage.warning(error instanceof Error ? error.message : "添加附件失败，请重试");
  }
}

function selectAttachments(event: Event) {
  const input = event.target as HTMLInputElement;
  addAttachments(Array.from(input.files ?? []));
  input.value = "";
}

function clearAttachmentDrag() {
  attachmentDragDepth = 0;
  draggingAttachments.value = false;
}

function dragEnterAttachments(event: DragEvent) {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.stopPropagation();
  if (creating.value || opening.value) return clearAttachmentDrag();
  attachmentDragDepth++;
  draggingAttachments.value = true;
}

function dragOverAttachments(event: DragEvent) {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = creating.value || opening.value ? "none" : "copy";
  if (creating.value || opening.value) return clearAttachmentDrag();
  attachmentDragDepth = Math.max(1, attachmentDragDepth);
  draggingAttachments.value = true;
}

function dragLeaveAttachments(event: DragEvent) {
  if (!draggingAttachments.value) return;
  attachmentDragDepth = Math.max(0, attachmentDragDepth - 1);
  const target = event.currentTarget;
  if (!attachmentDragDepth || (target instanceof Node && event.relatedTarget instanceof Node && !target.contains(event.relatedTarget))) clearAttachmentDrag();
}

function dropAttachments(event: DragEvent) {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.stopPropagation();
  clearAttachmentDrag();
  addAttachments(Array.from(event.dataTransfer.files));
}

function addAttachments(files: File[]) {
  if (creating.value || opening.value) return;
  for (const file of files) {
    const readableMimeType = getReadableFileMimeType(file.name, file.type);
    const mimeType = readableMimeType ?? file.type.split(";")[0]!.trim().toLowerCase();
    if (!readableMimeType && !/^(image|video)\//.test(mimeType)) {
      ElMessage.warning("只支持图片、视频和受支持的文本或文档文件");
      continue;
    }
    if (!file.size || file.size > 100 * 1024 * 1024) {
      ElMessage.warning("附件不能为空且不能超过 100 MB");
      continue;
    }
    if (mimeType === "text/plain" && file.size > 400000) {
      ElMessage.warning("文本附件不能超过 400 KB（400000 字节），请缩减内容后重试。");
      continue;
    }
    if (promptAttachments.value.length >= 20) {
      ElMessage.warning("每条消息最多添加 20 个附件");
      break;
    }
    promptAttachments.value.push({ name: file.name, path: "", mimeType, file });
  }
}

async function restoreAttachment(index: number) {
  const attachment = promptAttachments.value[index];
  if (attachment?.mimeType !== "text/plain" || creating.value || opening.value) return;
  try {
    const text = await readTextAttachment(attachment);
    const currentIndex = promptAttachments.value.indexOf(attachment);
    if (currentIndex < 0 || creating.value || opening.value) return;
    prompt.value += `${prompt.value ? "\n" : ""}${text}`;
    promptAttachments.value.splice(currentIndex, 1);
    await nextTick();
    promptInput.value?.focus();
    promptInput.value?.textarea?.setSelectionRange(prompt.value.length, prompt.value.length);
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : "取回文本失败，请重试");
  }
}

async function openProject(project?: Project) {
  if (creating.value || opening.value) return;
  opening.value = true;
  try {
    const directory = project?.directory ?? await relocationPicker.value?.chooseDirectory();
    if (!directory) return;
    try { await workspaceStore.openProject(directory); }
    catch (err) {
      if (!project || !axios.isAxiosError(err) || err.response?.status !== 404) throw err;
      const reselect = await ElMessageBox.confirm(`项目“${project.name}”的文件夹不存在，是否重新选择文件夹？`, "工作目录不存在", {
        confirmButtonText: "重新选择", cancelButtonText: "取消", type: "warning",
      }).then(() => true, () => false);
      if (!reselect) return;
      const directory = await relocationPicker.value?.chooseDirectory();
      if (!directory) return;
      await workspaceStore.openProject(directory, project.directory);
    }
    workspaceStore.projectLoading = true;
    // ACT: 打开已有工程时把当前首页视频设置随工程保存；未改动设置时保留该工程自己的值。
    if (homeVideoSettingsChanged()) storeHomeVideoSettings(workspaceStore.project!.directory);
    await router.push("/workspace");
  } catch (err) {
    workspaceStore.projectLoading = false;
    ElMessage.warning(axios.isAxiosError<{ message?: string }>(err)
      ? err.response?.data.message || "无法打开项目，请重试"
      : err instanceof Error ? err.message : "无法打开项目，请重试");
  } finally { opening.value = false; }
}

async function importProject(command: string | number | object) {
  if (creating.value || opening.value) return;
  if (command === "folder") return openProject();
  const directory = await relocationPicker.value?.chooseDirectory();
  if (!directory) return;
  archiveDirectory.value = directory;
  archiveInput.value?.click();
}

async function selectProjectArchive(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const directory = archiveDirectory.value;
  archiveDirectory.value = "";
  input.value = "";
  if (!file || !directory || creating.value || opening.value) return;
  if (!/\.zip$/i.test(file.name)) return ElMessage.warning("请选择 .easyvideogen.zip 项目包");
  opening.value = true;
  try {
    const { data } = await axios.post<{ code: number; data: { directory: string; name: string }; message: string }>("/api/workspaces/import", file, {
      params: { directory, fileName: file.name },
      headers: { "Content-Type": "application/zip", "x-easyvideogen-workspace": "1" },
    });
    await workspaceStore.addProject(data.data.directory, data.data.name);
    ElMessage.success(data.message || "项目已导入");
  } catch (error) {
    ElMessage.warning(axios.isAxiosError<{ message?: string }>(error)
      ? error.response?.data?.message || "导入项目失败，请重试"
      : error instanceof Error ? error.message : "导入项目失败，请重试");
  } finally { opening.value = false; }
}

async function exportProject(project: Project) {
  if (creating.value || opening.value || exportingDirectory.value) return;
  const directory = project.directory;
  exportingDirectory.value = directory;
  try {
    let name = project.name.replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]/g, "_").slice(0, 120).replace(/[. ]+$/, "");
    if (!name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "EasyVideoGen";
    const files = useWorkspaceFiles(directory);
    await saveFile(() => files.exportZip(pageLifetime.signal), `${name}.easyvideogen.zip`);
  } catch (error) {
    if (pageLifetime.signal.aborted) return;
    let message = error instanceof Error ? error.message : translate("导出项目失败，请重试");
    if (axios.isAxiosError(error)) {
      const data = error.response?.data instanceof Blob
        ? await error.response.data.text().then(JSON.parse).catch(() => null) : error.response?.data;
      if (typeof data?.message === "string") message = data.message;
    }
    ElMessage.warning(message);
  } finally { exportingDirectory.value = ""; }
}

async function renameProject(project: Project) {
  const result = await ElMessageBox.prompt("请输入项目名称", "重命名项目", {
    inputValue: project.name, confirmButtonText: "保存", cancelButtonText: "取消",
    inputValidator: value => !!value?.trim() || "项目名称不能为空",
  }).catch(() => null);
  if (result) workspaceStore.renameProject(project.directory, result.value);
}

async function createProject(fromPrompt = true) {
  if (creating.value || opening.value) return;
  if (fromPrompt && !workspaceDirectory.value) return ElMessage.warning("请先选择项目保存目录");
  creating.value = true;
  try {
    let path = workspaceDirectory.value;
    if (!fromPrompt) {
      const confirmed = await ElMessageBox.confirm(translate("请先选择项目保存目录"), "添加项目", {
        confirmButtonText: translate("选择工作目录"), cancelButtonText: "取消", type: "info",
      }).then(() => true, () => false);
      if (!confirmed) return;
      path = await relocationPicker.value?.chooseDirectory() ?? "";
      if (!path) return;
    }
    workspaceStore.projectLoading = true;
    const shouldSend = fromPrompt && Boolean(prompt.value.trim() || promptAttachments.value.length);
    await workspaceStore.openProject(path);
    if (shouldSend) storeHomeVideoSettings(workspaceStore.project!.directory);
    workspaceStore.pendingCanvasMode = pendingCanvasModeForSend(shouldSend);
    if (shouldSend) {
      workspaceStore.pendingAgentMessage = { directory: workspaceStore.project!.directory, prompt: prompt.value, attachments: [...promptAttachments.value], model: selectedModel.value, reasoningEffort: reasoningEffort.value, unattended: unattended.value, videoSettings: normalizeVideoSettings(videoSettings.value), submissionId: crypto.randomUUID() };
      workspaceStore.pendingHomeBlocking = true;
    }
    await router.push("/workspace");
    if (router.currentRoute.value.path !== "/workspace") workspaceStore.projectLoading = false;
  } catch (err) {
    workspaceStore.projectLoading = false;
    ElMessage.warning(axios.isAxiosError<{ message?: string }>(err)
      ? err.response?.data.message || "创建项目失败，请重试"
      : err instanceof Error ? err.message : "创建项目失败，请重试");
  } finally {
    creating.value = false;
  }
}
</script>

<style lang="scss" scoped>
:global(html:has(.homeLanding)),
:global(html:has(.homeLanding) body) {
  overscroll-behavior: auto;
}

:global(html:has(.homeLanding) body) {
  overflow: hidden;
}

.homeLanding {
  .attachmentDropOverlay {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    border-radius: inherit;
    background: color-mix(in srgb, var(--surface) 96%, transparent);
    color: var(--ink);
    pointer-events: none;

    strong { font-size: 14px; font-weight: 500; }
    span { color: var(--muted); font-size: 12px; }
  }

  .composer {
    position: relative;

    &.draggingAttachments {
      border-color: var(--brand-500);
    }
  }

  .promptAttachments {
    margin-bottom: 12px;
  }

  :deep(.el-textarea__inner) {
    min-height: 76px;
    padding: 0;
    border: 0;
    box-shadow: none;
    background: transparent;
    font-size: 15.5px;
    line-height: 1.7;
    color: var(--ink);
  }

  .composer-foot {
    :deep(.tool-chip.el-button) {
      height: auto;
      padding: 8px 11px;
      margin: 0;
      border: 0;
      font-size: 12px;
      color: var(--ink-2);
      border-radius: 9px;

      &:hover {
        background: var(--bg-2);
        color: var(--brand-600);
      }

      &.unattendedButton.active {
        background: color-mix(in srgb, var(--brand-600) 92%, #000);
        color: #fff;
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand-500) 18%, transparent);
      }
    }

    :deep(.send-btn.el-button) {
      width: 42px;
      height: 42px;
      margin-left: auto;
      padding: 0;
      border: 0;
      border-radius: 13px;
      background: var(--brand-grad);
      box-shadow: var(--sh-glow), inset 0 1px 0 rgb(255 255 255 / 25%);

      &.is-loading {
        opacity: 0.85;
      }
    }

    :deep(.composer-foot .el-button:not(.send-btn)) {
      height: auto;
    }
  }

  .workspaceHint {
    margin: 10px 2px 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
  }

  .proj-tools {
    :deep(.btn.el-button) {
      height: 36px;
      padding: 0 15px;
      border: 1px solid var(--line-2);
      border-radius: 10px;
      color: var(--ink-2);
      background: var(--surface);
      font-size: 12.5px;
      font-weight: 600;

      &:hover {
        border-color: var(--brand-400);
        color: var(--brand-600);
      }
    }
  }

  .proj-actions {
    :deep(.el-button) {
      width: 30px;
      height: 30px;
      margin: 0;
      padding: 0;
      color: var(--ink-2);

      &:hover {
        color: var(--ink);
      }
    }
  }
}
</style>
