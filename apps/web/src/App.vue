<template>
  <el-config-provider :locale="elementLocale">
    <config-provider :globalConfig="tdesignLocale">
      <router-view v-slot="{ Component: currentComponent }">
        <component :is="currentComponent" v-if="!routeRenderError" :key="routeViewKey" />
        <template v-else>
          <el-result icon="warning" title="页面没有正常显示" sub-title="项目文件没有被修改。可以重试重新挂载当前页面。">
            <template #extra>
              <el-button type="primary" @click="retryRoute">重试</el-button>
            </template>
          </el-result>
          <details class="routeRenderDetails">
            <summary>技术详情</summary>
            <pre>{{ routeRenderError }}</pre>
          </details>
        </template>
      </router-view>
      <loadingPage v-model:visible="workspaceStore.projectLoadingVisible" v-model:drawn="workspaceStore.projectLoadingDrawn" :active="workspaceStore.projectLoading" />
      <ffmpegRequired />
      <desktopQuit v-if="actualPlatform.isDesktop" />
      <updateBox
        v-if="updateBoxBuild && !installFailure"
        v-model="updateBoxVisible"
        :version="updateBoxBuild.version"
        :buildCode="updateBoxBuild.hash"
        @opened="rememberUpdateBox"
        @close="rememberUpdateBox" />
      <el-dialog v-if="installFailure" v-model="installFailureVisible" title="更新未成功" width="min(520px, 92vw)" alignCenter appendToBody :closeOnClickModal="false">
        <div v-if="installFailure" class="installFailureContent">
          <p class="failureMessage">{{ installFailure.message }}</p>
          <dl class="failureVersions">
            <div>
              <dt>当前运行版本</dt>
              <dd><strong>{{ installFailure.currentVersion ? `v${installFailure.currentVersion}` : "未知版本" }}</strong><code>{{ installFailure.currentHash || "构建标识未知" }}</code></dd>
            </div>
            <div>
              <dt>本次更新目标</dt>
              <dd><strong>{{ installFailure.targetVersion ? `v${installFailure.targetVersion}` : "未知版本" }}</strong><code>{{ installFailure.targetHash || "构建标识未知" }}</code></dd>
            </div>
          </dl>
          <p class="failureHint">请下载适合当前系统的最新完整安装包，关闭客户端后重新安装。</p>
        </div>
        <template #footer>
          <el-button @click="installFailureVisible = false">稍后</el-button>
          <el-button tag="a" type="primary" :href="installFailure.downloadUrl" target="_blank" rel="noopener noreferrer">前往下载页</el-button>
        </template>
      </el-dialog>
    </config-provider>
  </el-config-provider>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onErrorCaptured, ref, shallowRef, watch, watchEffect } from "vue";
import { ElMessage, useZIndex } from "element-plus";
import { elementLocales } from "@easyvideogen/i18n/elementPlus";
import { ConfigProvider, type GlobalConfigProvider } from "tdesign-vue-next";
import tdesignZhCn from "tdesign-vue-next/es/locale/zh_CN";
import tdesignEn from "tdesign-vue-next/es/locale/en_US";
import { locale } from "@easyvideogen/i18n/vue";
import type { updateSnapshot } from "@easyvideogen/server/desktop";
import { chatLocale } from "@/lib/i18n";
import { actualPlatform } from "@/lib/platform";
import { saveSettings, settings, uiSettings } from "@/stores/settings";
import { desktopUpdateSnapshot, stopDesktopUpdateObservation } from "@/stores/desktopUpdate";
import { useWorkspaceStore } from "@/stores/workspace";
import loadingPage from "@/components/loadingPage.vue";
import { useMcpControl } from "@/lib/mcpControl";
import { notificationTargetFromEvent, stagePendingNotificationTarget, consumePendingNotificationTarget } from "@/lib/notification";
import router from "@/router";
import { appCommandDefinitions, createCommandRegistry, type CommandContext } from "@/lib/commands";
import ffmpegRequired from "@/components/settings/ffmpegRequired.vue";
import desktopQuit from "@/components/desktopQuit.vue";
import updateBox from "@/components/updateBox.vue";
import "element-plus/theme-chalk/dark/css-vars.css";

useMcpControl();
const workspaceStore = useWorkspaceStore();

// ACT: 通知激活监听常驻应用入口；首页收到目标时先打开对应项目并进入工作区，不能只暂存后停在 #/home。
async function handleNotificationActivation(event: Event) {
  const target = notificationTargetFromEvent(event);
  if (!target) return;
  stagePendingNotificationTarget(target);
  if (router.currentRoute.value.path === "/workspace") return;
  try {
    await workspaceStore.openProject(target.directory);
    await router.push("/workspace");
  } catch (error) {
    consumePendingNotificationTarget();
    ElMessage.warning(`无法打开通知对应的项目：${error instanceof Error ? error.message : "项目不存在或不可访问"}`);
  }
}
if (typeof window !== "undefined") window.addEventListener("easyvideogen:notification-activation", handleNotificationActivation);
onBeforeUnmount(() => window.removeEventListener("easyvideogen:notification-activation", handleNotificationActivation));

const routeRenderError = ref("");
const routeViewKey = ref(0);
function retryRoute() {
  routeRenderError.value = "";
  routeViewKey.value++;
}
onErrorCaptured(error => {
  // ACT: 路由组件已装载但 setup/render 抛错时 router.push 已经 resolve；这里提供可恢复边界，避免工作区卸载后只剩空白。
  routeRenderError.value = error instanceof Error ? error.message : String(error);
  routeViewKey.value++;
  // ACT: 工作区 setup 提前抛错时，加载遮罩会一直盖住错误边界和重试按钮，用户既看不到原因也点不到重试。
  workspaceStore.projectLoadingVisible = false;
  workspaceStore.projectLoading = false;
  console.error("页面渲染失败：", error);
  return false;
});

const tdesignLocales = {
  "zh-CN": tdesignZhCn, en: tdesignEn,
};
const elementLocale = computed(() => elementLocales[locale.value]);
// ACT: TDesign 自带语言包声明为 readonly，而 ConfigProvider 的只读使用接口声明为可写。
const tdesignLocale = computed(() => ({ ...tdesignLocales[locale.value], chat: chatLocale.value }) as unknown as GlobalConfigProvider);

const updateBoxVisible = ref(false);
const updateBoxBuild = shallowRef<{ version: string; hash: string }>();
const shownUpdateBuilds = new Set<string>();
const installFailureVisible = ref(false);
const installFailure = shallowRef<updateSnapshot["installFailure"]>();
const shownInstallAttempts = new Set<string>();

watch(desktopUpdateSnapshot, snapshot => {
  if (!actualPlatform.isDesktop || !snapshot) return;
  if (snapshot.installFailure) {
    installFailure.value = snapshot.installFailure;
    updateBoxVisible.value = false;
    const attemptId = snapshot.installFailure.attemptId;
    if (shownInstallAttempts.has(attemptId)) return;
    shownInstallAttempts.add(attemptId);
    // ACT: 同一 WebView 刷新后仍不重复提醒；退出客户端后新会话可再次提醒。
    try {
      const key = `desktopUpdateFailure:${attemptId}`;
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, "1");
    } catch { /* 存储不可用时仍按当前页面去重。 */ }
    installFailureVisible.value = true;
    return;
  }
  if (!snapshot.version || !snapshot.hash || snapshot.channel === "dev") return;
  if (installFailure.value) {
    if (snapshot.error || snapshot.updating || snapshot.version !== installFailure.value.targetVersion || snapshot.hash !== installFailure.value.targetHash) return;
    installFailure.value = undefined;
    installFailureVisible.value = false;
  }
  const buildKey = `${snapshot.version}:${snapshot.hash}`;
  const seenBuilds = settings.value.updateBoxSeenBuilds;
  if (shownUpdateBuilds.has(buildKey) || Array.isArray(seenBuilds) && seenBuilds.includes(buildKey)) return;
  shownUpdateBuilds.add(buildKey);
  updateBoxBuild.value = { version: snapshot.version, hash: snapshot.hash };
  updateBoxVisible.value = true;
}, { immediate: true });

function rememberUpdateBox() {
  if (!updateBoxBuild.value) return;
  const buildKey = `${updateBoxBuild.value.version}:${updateBoxBuild.value.hash}`;
  // ACT: 桌面端启动端口会变化，复用应用设置；展示完成或提前关闭时记录，保存队列内去重。
  void saveSettings(current => {
    const seenBuilds = Array.isArray(current.updateBoxSeenBuilds) ? current.updateBoxSeenBuilds.filter(value => typeof value === "string") : [];
    return seenBuilds.includes(buildKey) ? undefined : { updateBoxSeenBuilds: [...seenBuilds, buildKey] };
  }).catch(() => { ElMessage.warning("更新说明的展示记录保存失败，下次启动时可能再次显示。"); });
}

function preventPageZoom(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey) event.preventDefault();
}
const appCommands = createCommandRegistry(appCommandDefinitions.map(definition => ({
  ...definition,
  run: (context: CommandContext) => context.event.preventDefault(),
})));
function preventPageZoomShortcut(event: KeyboardEvent) {
  appCommands.dispatch(event);
}
// 仅取消浏览器默认缩放，继续传递事件供 Vue Flow 缩放画布。
window.addEventListener("wheel", preventPageZoom, { capture: true, passive: false });
// 画布在捕获阶段先处理自己的快捷键，再在冒泡阶段取消浏览器缩放。
window.addEventListener("keydown", preventPageZoomShortcut);
onBeforeUnmount(() => {
  stopDesktopUpdateObservation();
  window.removeEventListener("wheel", preventPageZoom, true);
  window.removeEventListener("keydown", preventPageZoomShortcut);
});

const { currentZIndex } = useZIndex();
watchEffect(() => document.documentElement.style.setProperty("--markdown-tooltip-z-index", String(currentZIndex.value + 1)));

const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
const systemDark = ref(systemTheme.matches);
function updateSystemTheme(event: MediaQueryListEvent) {
  systemDark.value = event.matches;
}
systemTheme.addEventListener("change", updateSystemTheme);
onBeforeUnmount(() => systemTheme.removeEventListener("change", updateSystemTheme));

watchEffect(() => {
  const { theme, primaryColor, fontScale, radius } = uiSettings.value;
  const dark = theme === "system" ? systemDark.value : theme === "dark";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.setAttribute("theme-mode", dark ? "dark" : "light");
  root.style.colorScheme = dark ? "dark" : "light";
  root.style.fontSize = `${(16 * fontScale) / 100}px`;
  root.style.setProperty("--ui-radius", `${radius}px`);
  root.style.setProperty("--el-color-primary", primaryColor);
  for (let level = 1; level <= 9; level++) {
    root.style.setProperty(
      `--el-color-primary-light-${level}`,
      `color-mix(in srgb, ${primaryColor} ${100 - level * 10}%, ${dark ? "#141414" : "#fff"})`
    );
  }
  root.style.setProperty("--el-color-primary-dark-2", `color-mix(in srgb, ${primaryColor} 80%, ${dark ? "#fff" : "#000"})`);
});
</script>

<style lang="scss">
html {
  background-color: var(--el-bg-color);
  color: var(--el-text-color-primary);
}

.installFailureContent {
  .failureMessage {
    margin: 0;
    max-height: 160px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--el-color-warning);
    line-height: 1.7;
  }

  .failureVersions {
    margin: 20px 0;
    padding: 14px;
    display: grid;
    gap: 16px;
    border-radius: var(--ui-radius);
    background: var(--el-fill-color-light);

    > div {
      dt { margin-bottom: 6px; color: var(--el-text-color-secondary); }
      dd {
        margin: 0;
        display: flex;
        flex-direction: column;
        gap: 5px;
        code { font-size: 12px; overflow-wrap: anywhere; }
      }
    }
  }

  .failureHint { margin: 0; line-height: 1.7; }
}

// ACT: RTL 只改变界面阅读方向，画布坐标、代码和技术值保留从左到右。
.vue-flow,
pre,
code,
input[type="url"],
input[type="email"],
input[type="password"],
input[type="number"],
input[inputmode="numeric"],
input[inputmode="decimal"],
.projectPath,
.locationPath {
  direction: ltr;
  unicode-bidi: isolate;
}

.routeRenderDetails,
.startupFailureDetails {
  margin-top: 12px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  text-align: left;

  summary { cursor: pointer; }
  pre {
    max-height: 240px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
}

.vue-flow {
  --vf-node-bg: var(--el-bg-color-overlay);
  --vf-node-text: var(--el-text-color-primary);
  --vf-node-color: var(--el-border-color-darker);
  --vf-connection-path: var(--el-text-color-secondary);
  --vf-handle: var(--el-text-color-secondary);

  .vue-flow__minimap {
    background-color: var(--el-bg-color);
  }
}
</style>
