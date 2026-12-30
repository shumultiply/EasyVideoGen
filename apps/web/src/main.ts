import { createApp, h, nextTick } from "vue";
import { ElButton, ElResult } from "element-plus";
import { createPinia } from "pinia";
import { createPersistedState } from "pinia-plugin-persistedstate";
import App from "./App.vue";
import "@/assets/main.scss";
import "element-plus/es/components/message-box/style/css";
import "element-plus/es/components/button/style/css";
import "element-plus/es/components/result/style/css";

import router from "@/router";
import { registerDesktopProtocol } from "@/lib/desktopProtocol";
import { registerDownloads } from "@/lib/saveFile";
import { actualPlatform } from "@/lib/platform";
import { loadSettings, settingsStorage } from "@/stores/settings";
import { registerDesktopAutoUpdate } from "@/stores/desktopUpdate";
import { registerLanguage } from "@/lib/i18n";
import { locale, translate } from "@easyvideogen/i18n/vue";

// ACT: 部署会清理旧 hash 文件；旧页面首次遇到失效懒加载块时只刷新一次，持续失败仍交给原错误界面，避免刷新循环。
window.addEventListener("vite:preloadError", event => {
  const failure = (event as unknown as CustomEvent<{ message?: unknown }>).detail?.message;
  const key = `easyvideogen:chunk-reload:${typeof failure === "string" ? failure : "unknown"}`;
  let attempted = false;
  try {
    attempted = sessionStorage.getItem(key) === "1";
    if (!attempted) sessionStorage.setItem(key, "1");
  } catch { /* 存储不可用时仍只按本次页面生命周期尝试。 */ }
  if (attempted) return;
  event.preventDefault();
  window.location.reload();
});

const app = createApp(App);
app.onUnmount(registerLanguage());
const requiresWebView2Update = actualPlatform.isDesktop && actualPlatform.isWindows
  && [Map.groupBy, URL.canParse, Promise.withResolvers].some(method => typeof method !== "function");
let isMounted = false;

async function notifyDesktopReady(failed = false) {
  if (!actualPlatform.isDesktop) return;
  const response = await fetch("/api/desktop/ready", {
    method: "POST",
    headers: { "x-easyvideogen-desktop": "1", "Content-Type": "application/json", "Accept-Language": locale.value },
    body: JSON.stringify({ failed }),
  });
  if (!response.ok) throw new Error((await response.json()).message || `通知桌面就绪失败（${response.status}）`);
}

// ACT: 管理 cookie 只能经 /api/settings/managementSession 在可信来源校验后签发（获取 / 与 /index.html 不再注入）；
// 必须在初始化时先换取同站 HttpOnly 管理会话再读设置（设置读取要求管理凭证），失败明确报错而不是静默继续。
async function ensureManagementSession() {
  if (actualPlatform.isDesktop) return;
  const response = await fetch("/api/settings/managementSession", { headers: { "x-easyvideogen-workspace": "1" } });
  if (response.ok) return;
  const detail = await response.json().catch(() => undefined) as { message?: unknown } | undefined;
  throw new Error(typeof detail?.message === "string" && detail.message
    ? detail.message
    : `初始化管理会话失败（${response.status}），请刷新页面重试`);
}

async function start() {
  // ACT: 已安装客户端的自动更新不经过 NSIS；启动时阻止缺少所需 API 的旧 WebView2 进入业务页面。
  if (requiresWebView2Update) throw new Error("当前 Microsoft Edge WebView2 Runtime 版本过旧。请以管理员身份运行微软最新版安装器；若仍提示已安装，请修复 WebView2 或联系管理员检查更新服务。更新完成后，请完全退出 EasyVideoGen 再重新打开。");
  await ensureManagementSession();
  await loadSettings();
  app.use(createPinia().use(createPersistedState({ storage: settingsStorage })));
  app.use(router);
  await router.isReady();
  app.mount("#app");
  isMounted = true;
  app.onUnmount(registerDownloads());
  if (!actualPlatform.isDesktop) return;
  app.onUnmount(registerDesktopProtocol());
  await nextTick();
  // ACT: 隐藏的 WebView 不依赖 requestAnimationFrame；等待首页挂载和页面资源就绪。
  if (document.readyState !== "complete") {
    await new Promise<void>((resolve) => window.addEventListener("load", () => resolve(), { once: true }));
  }
  await notifyDesktopReady();
  app.onUnmount(registerDesktopAutoUpdate());
}

start().catch(async (error) => {
  console.error("页面初始化失败：", error);
  if (isMounted) app.unmount();
  const detail = error instanceof Error ? error.message : String(error);
  createApp({
    render: () => h(ElResult, {
      icon: "warning",
      title: translate("启动没有完成"),
      subTitle: requiresWebView2Update
        ? translate("需要更新 WebView2 后重新打开应用。")
        : translate("应用没有完成启动，可以重试。"),
    }, {
      extra: () => [
        h(ElButton, {
          type: "primary",
          onClick: () => requiresWebView2Update
            ? window.open("https://developer.microsoft.com/microsoft-edge/webview2/#download", "_blank")
            : window.location.reload(),
        }, () => requiresWebView2Update ? translate("前往微软官网更新") : translate("重试")),
        h("details", { class: "startupFailureDetails" }, [
          h("summary", null, translate("技术详情")),
          h("pre", null, detail),
        ]),
      ],
    }),
  }).mount("#app");
  await nextTick();
  // ACT: 错误页也要结束启动动画，但不能消费尚未注册监听的安装请求。
  await notifyDesktopReady(true).catch((error) => console.error("显示启动错误页失败：", error));
});
