// ACT: 必须在任何 @easyvideogen/server / undici 模块之前求值，见 polyfills.ts。
import "./polyfills";
import { setLocaleFallback, t, translateMessage } from "@easyvideogen/server/i18n";
import { setRuntimeHost } from "@easyvideogen/server/platform";
import { detectLocale, normalizeLocale } from "@easyvideogen/i18n";
import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, writeAtomicSync } from "@easyvideogen/file";
import { file } from "@easyvideogen/file/bun";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { dlopen, ptr } from "bun:ffi";
import type { DesktopRuntime, PluginInstallRequest } from "@easyvideogen/server/desktop";
import { keepMacWebViewsActive, showNativeSplash } from "@easyvideogen/startup";
import Electrobun, { ApplicationMenu, BrowserWindow, PATHS, Screen, Utils, Updater } from "electrobun/main";
import { parseInstallUrl } from "./protocol";
import saveFile, { saveWorkspaceFile, selectSaveFile } from "./saveFile";
import createWindowsUpdater, { confirmWindowsUpdateStartup } from "./update/windowsUpdater";
import prepareWebviewRuntime from "./webviewRuntime";
import { LEGACY_WINDOWS_PROTOCOL_REG_KEY } from "@easyvideogen/server/upgrade/legacyIdentityMigrate";

const execFileAsync = promisify(execFile);
const pendingInstalls: PluginInstallRequest[] = [];
let deliverInstall: ((request: PluginInstallRequest) => void) | undefined;
function openUrl(url: string) {
  const request = parseInstallUrl(url);
  if (deliverInstall) deliverInstall(request);
  else if (!pendingInstalls.some(item => item.type === request.type && item.url === request.url)) {
    if (pendingInstalls.length >= 20) throw new Error(t`待确认的安装请求过多，请稍后重试`);
    pendingInstalls.push(request);
  }
}
// 冷启动的 macOS URL 可能先于窗口就绪到达，先接收再等待页面挂载。
Electrobun.events.on("open-url", event => {
  try { openUrl(event.data.url); }
  catch (error) {
    void Utils.showMessageBox({ type: "error", title: t`安装链接无效`, message: translateMessage(error instanceof Error ? error.message : "无法打开安装链接") });
  }
});

async function restoreInstallRegistration(installDirectory: string) {
  const uninstaller = resolve(installDirectory, "UninstallNSIS.exe");
  if (process.platform === "win32" && existsSync(uninstaller)) {
    try {
      // SDK 启动和更新会重写卸载入口；安装了 NSIS 时统一交给它处理数据保留选项。
      const { identifier, channel } = await file(resolve(PATHS.RESOURCES_FOLDER, "version.json")).json();
      const registryKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${identifier}.${channel}`;
      for (const [name, command] of [["UninstallString", `"${uninstaller}"`], ["QuietUninstallString", `"${uninstaller}" /S`]]) {
        await execFileAsync("reg.exe", ["add", registryKey, "/v", name, "/t", "REG_SZ", "/d", command, "/f"], { windowsHide: true });
      }
      const protocolLauncher = resolve(PATHS.RESOURCES_FOLDER, "app/protocolLauncher.exe");
      if (existsSync(protocolLauncher)) {
        const protocolKey = "HKCU\\Software\\Classes\\easyvideogen";
        const commandKey = `${protocolKey}\\shell\\open\\command`;
        const command = `"${protocolLauncher}" "%1"`;
        let protocolExists = true;
        try {
          await execFileAsync("reg.exe", ["query", protocolKey], { windowsHide: true });
        } catch (error) {
          if ((error as { code?: number }).code !== 1) throw error;
          protocolExists = false;
        }
        // ACT: 自动更新不经过 NSIS；仅补全缺失协议，已有注册（包括其他安装）保持不动。
        if (!protocolExists) {
          for (const [key, value] of [[protocolKey, "URL:EasyVideoGen Protocol"], [`${protocolKey}\\DefaultIcon`, `"${resolve(PATHS.RESOURCES_FOLDER, "app.ico")}",0`], [commandKey, command]]) {
            await execFileAsync("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], { windowsHide: true });
          }
          await execFileAsync("reg.exe", ["add", protocolKey, "/v", "URL Protocol", "/t", "REG_SZ", "/d", "", "/f"], { windowsHide: true });
        }
        // One-shot cleanup of pre-rebrand protocol registration (canonical key in legacyIdentityMigrate).
        await execFileAsync("reg.exe", ["delete", LEGACY_WINDOWS_PROTOCOL_REG_KEY, "/f"], { windowsHide: true }).catch(() => undefined);
      }
    } catch (error) {
      console.error("恢复桌面安装注册信息失败：", error);
    }
  }
}

async function start() {
  let splash: Awaited<ReturnType<typeof showNativeSplash>> | undefined;
  let desktopConnection: Awaited<ReturnType<typeof import("./connection").default>> | undefined;
  let isClosing = false;

  try {
    // Windows 的 data 与 app 同级；macOS 的 data 与 .app 同级，避免随程序更新被替换。
    const installDirectory = resolve(PATHS.RESOURCES_FOLDER, process.platform === "darwin" ? "../../.." : "../..");
    const dataDirectory = process.env.EASYVIDEOGEN_DATA_DIR ?? resolve(installDirectory, "data");
    // ACT: 先显示原生动画，再加载服务，避免初始化期间没有反馈。
    const startupSettings = await file(resolve(dataDirectory, "settings.json")).json().catch((error) => {
      if (error.code !== "ENOENT") console.error("读取启动设置失败，使用默认启动动画：", error);
      return null;
    });
    setLocaleFallback(() => normalizeLocale(startupSettings?.settings?.ui?.language)
      ?? detectLocale([Intl.DateTimeFormat().resolvedOptions().locale]));
    if (process.platform === "darwin") {
      // ACT: WKWebView 的 Command 编辑快捷键由原生菜单角色交给当前响应者处理。
      ApplicationMenu.setApplicationMenu([
        { label: "EasyVideoGen", submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ] },
        { label: t`编辑`, submenu: [
          { role: "undo", label: t`撤销` },
          { role: "redo", label: t`重做` },
          { type: "separator" },
          { role: "cut", label: t`剪切` },
          { role: "copy", label: t`复制` },
          { role: "paste", label: t`粘贴` },
          { role: "selectAll", label: t`全选` },
        ] },
      ]);
    }
    try {
      if (startupSettings?.settings?.ui?.startupAnimation !== false) {
        splash = await showNativeSplash(resolve(PATHS.VIEWS_FOLDER, "../startup"), () => {
          isClosing = true;
          splash = undefined;
          Utils.quit();
        });
      }
    } catch (error) {
      console.error("原生启动画面创建失败：", error);
    }
    if (isClosing) {
      splash?.close();
      return;
    }
    setRuntimeHost("desktop");
    const { createApp } = await import("@easyvideogen/server/app");
    const { closeBrowsers } = await import("@easyvideogen/server/browser");
    const { hash, version } = await file(resolve(PATHS.RESOURCES_FOLDER, "version.json")).json();
    if (typeof hash !== "string" || !hash) throw new Error(t`应用构建标识缺失，无法同步内置插件`);
    const app = await createApp({
      webRoot: resolve(PATHS.VIEWS_FOLDER, "mainview"),
      appVersion: typeof version === "string" ? version : "",
      dataDirectory,
      toolsRoot: resolve(PATHS.VIEWS_FOLDER, "../tools"),
      nodesRoot: resolve(PATHS.VIEWS_FOLDER, "../nodes"),
      extRoot: resolve(PATHS.VIEWS_FOLDER, "../ext"),
      providersRoot: resolve(PATHS.VIEWS_FOLDER, "../providers"),
      skillsRoot: resolve(PATHS.VIEWS_FOLDER, "../skills"),
      pluginRevision: hash,
    });
    const { default: createDesktopConnection } = await import("./connection");
    const connection = desktopConnection = await createDesktopConnection(app, resolve(PATHS.VIEWS_FOLDER, "../mcp/stdio.js"));
    await prepareWebviewRuntime(PATHS.RESOURCES_FOLDER);
    if (isClosing) { await connection.close(); return; }
    console.log(`桌面服务：http://127.0.0.1:${connection.port}`);

    const { workArea } = Screen.getPrimaryDisplay();
    // ACT: 宽高分别限制在屏幕可用区域内，预留标题栏和边距，不固定比例。
    const width = Math.min(1280, workArea.width - 64);
    const height = Math.min(960, workArea.height - 64);
    const mainWindow = new BrowserWindow({
      title: "EasyVideoGen",
      url: `http://127.0.0.1:${connection.port}/?desktop=1`,
      navigationRules: JSON.stringify(getNavigationRules(connection.port)),
      // ACT: Windows SDK 未接管普通新窗口请求，在创建 WebView 弹窗前交给宿主。
      preload: `
        (() => {
          function openExternal(url) {
            const target = new URL(url, document.baseURI);
            if (!["http:", "https:"].includes(target.protocol)) return false;
            if (window === window.top && target.origin === window.location.origin) return false;
            window.__electrobunSendToHost({ type: "openExternal", url: target.href });
            return true;
          }
          const openWindow = window.open.bind(window);
          window.open = (url, ...options) => url && openExternal(url) ? null : openWindow(url, ...options);
          function openLink(event) {
            if (event.button !== 0 && event.button !== 1) return;
            const link = event.composedPath().find(element => element instanceof HTMLAnchorElement);
            if (!link?.href || !openExternal(link.href)) return;
            event.preventDefault();
          }
          window.addEventListener("click", openLink, true);
          window.addEventListener("auxclick", openLink, true);
        })();
      `,
      hidden: Boolean(splash),
      frame: {
        width,
        height,
        x: workArea.x + Math.round((workArea.width - width) / 2),
        y: workArea.y + Math.round((workArea.height - height) / 2),
      },
    });
    const quitApproval = new AsyncLocalStorage<boolean>();
    let quitReady = false;
    let quitAckTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingQuit: { requestId: string; resolve: (confirmed: boolean | undefined) => void } | undefined;
    async function confirmQuit() {
      if (isClosing) return true;
      if (pendingQuit) return false;
      const { promise, resolve } = Promise.withResolvers<boolean | undefined>();
      const request = { requestId: crypto.randomUUID(), resolve };
      pendingQuit = request;
      try {
        if (quitReady) {
          try {
            mainWindow.unminimize();
            mainWindow.show();
            mainWindow.activate();
            // ACT: 只限制页面接收请求的时间，不限制用户阅读弹窗；页面失去响应时仍可退出。
            quitAckTimer = setTimeout(() => request.resolve(undefined), 3000);
            // ACT: WebView2 全屏视频会压在普通 DOM 弹窗上方；先退出全屏，再显示退出确认框，
            // 否则点击 Windows 标题栏的关闭按钮时，确认框虽然已创建但用户看不到。
            mainWindow.webview.executeJavascript(`(async () => {
              if (document.fullscreenElement) {
                try { await document.exitFullscreen(); } catch { /* 退出确认仍继续；超时后使用原生后备弹窗。 */ }
              }
              window.dispatchEvent(new CustomEvent("easyvideogen:confirm-quit", { detail: ${JSON.stringify({ requestId: request.requestId })} }));
            })();`);
            const confirmed = await promise;
            if (confirmed !== undefined) return confirmed;
            mainWindow.webview.executeJavascript(`window.dispatchEvent(new CustomEvent("easyvideogen:confirm-quit", { detail: ${JSON.stringify({ requestId: request.requestId, cancelled: true })} }));`);
          } catch (error) {
            console.error("应用内退出弹窗显示失败：", error);
          } finally {
            clearTimeout(quitAckTimer);
          }
        }
        // ACT: 页面未就绪或加载失败时保留原生后备，正常界面使用应用内弹窗。
        const result = await Utils.showMessageBox({
          type: "warning",
          title: t`退出 EasyVideoGen`,
          message: t`退出后，正在运行的任务将被中断。确定要退出吗？`,
          buttons: [t`取消`, t`退出`],
          defaultId: 0,
          cancelId: 0,
        });
        return result.response === 1;
      } finally {
        if (pendingQuit === request) pendingQuit = undefined;
      }
    }
    function requestQuit(event: { response?: { allow: boolean } }) {
      if (isClosing || quitApproval.getStore()) return;
      event.response = { allow: false };
      if (pendingQuit) return;
      void confirmQuit().then(confirmed => {
        // ACT: 只在确认退出（confirmQuit 返回 true）后停工作台调度；关窗、取消退出都不停。
        if (confirmed) quitApproval.run(true, () => {
          void import("@easyvideogen/server/workbench").then(({ stop }) => stop()).finally(() => Utils.quit());
        });
      }).catch(error => console.error("退出确认失败：", error));
    }
    Electrobun.events.on(`will-close-${mainWindow.id}`, requestQuit);
    Electrobun.events.on("before-quit", requestQuit);
    let isControlHeld = () => false;
    let navigationTimer: ReturnType<typeof setTimeout> | undefined;
    function openLink(detail: unknown) {
      if (isClosing) return;
      const url = typeof detail === "string" ? detail : detail && typeof detail === "object" && "url" in detail ? detail.url : undefined;
      if (typeof url !== "string" || !URL.canParse(url)) return;
      const target = new URL(url);
      if (target.protocol !== "http:" && target.protocol !== "https:") return;
      const current = new URL(mainWindow.webview.url!);
      if (process.platform === "win32" && target.origin === current.origin && target.pathname === current.pathname && target.search === current.search) {
        // ACT: SDK 把 Ctrl 刷新误判为新窗口；松开后恢复内部导航，避免再次触发误判。
        clearTimeout(navigationTimer);
        const navigate = () => {
          if (isClosing) return;
          if (isControlHeld()) { navigationTimer = setTimeout(navigate, 50); return; }
          navigationTimer = undefined;
          mainWindow.webview.loadURL(target.href);
        };
        navigate();
        return;
      }
      if (!Utils.openExternal(target.href)) {
        void Utils.showMessageBox({ type: "error", title: t`打开链接失败`, message: t`请检查默认浏览器设置后重试。` });
      }
    }
    // ACT: 两版 SDK 的全局事件不带 WebView ID，使用事件名后缀限定主窗口。
    Electrobun.events.on(`new-window-open-${mainWindow.webview.id}`, (event: { data: { detail: unknown } }) => openLink(event.data.detail));
    Electrobun.events.on(`host-message-${mainWindow.webview.id}`, (event: { data: { detail: unknown } }) => {
      const detail = event.data.detail;
      if (!detail || typeof detail !== "object" || !("type" in detail)) return;
      if (detail.type === "openExternal") openLink(detail);
      if (detail.type === "quitReady" && "ready" in detail && typeof detail.ready === "boolean") {
        quitReady = detail.ready;
        if (!quitReady) pendingQuit?.resolve(false);
      }
      if (detail.type === "quitShown" && "requestId" in detail && detail.requestId === pendingQuit?.requestId) clearTimeout(quitAckTimer);
      if (detail.type === "confirmQuit" && "requestId" in detail && detail.requestId === pendingQuit?.requestId
        && "confirmed" in detail && typeof detail.confirmed === "boolean") pendingQuit?.resolve(detail.confirmed);
      // 显式配对：只由用户在桌面端确认后登记当前用户的宿主与唯一许可扩展。
      if (detail.type === "pairBrowserHost" && "extensionId" in detail && typeof detail.extensionId === "string") {
        void (async () => {
          const { installBrowserHost } = await import("./browserHost");
          const result = await installBrowserHost({
            homeDirectory: homedir(),
            dataDirectory,
            extensionId: detail.extensionId as string,
            hostPath: process.execPath,
            installPath: installDirectory,
          });
          mainWindow.webview.executeJavascript(`window.dispatchEvent(new CustomEvent("easyvideogen:browser-host-installed", { detail: ${JSON.stringify(result)} }));`);
        })().catch(error => console.error("浏览器配对登记失败：", error));
      }
    });
    // 页面重载时监听器随旧页面销毁，安装请求等新页面 ready 后再投递。
    Electrobun.events.on(`will-navigate-${mainWindow.webview.id}`, (event: { data: { detail: unknown } }) => {
      let detail = event.data.detail;
      if (typeof detail === "string") {
        try { detail = JSON.parse(detail); }
        catch { /* 兼容直接携带 URL 的导航通知。 */ }
      }
      if (detail && typeof detail === "object" && "allowed" in detail && detail.allowed === false) {
        openLink(detail);
        return;
      }
      quitReady = false;
      pendingQuit?.resolve(false);
      deliverInstall = undefined;
    });
    // ACT: 通知点击先恢复并聚焦窗口，再可选解析本机签发的一次性目标；不把参数当 URL 执行，也不打开外部链接。
    const activatedNotificationIds = new Set<string>();
    Electrobun.events.on("notification-clicked", (event: { data?: { detail?: unknown } }) => {
      if (isClosing) return;
      // ACT: 目标过期、重启或解析器缺失时窗口也必须回到前台，不能因解析失败而留在后台。
      mainWindow.unminimize();
      mainWindow.show();
      mainWindow.activate();
      const detail = event?.data?.detail;
      const rawId = typeof detail === "string"
        ? detail
        : detail && typeof detail === "object" && "notificationId" in detail ? (detail as { notificationId?: unknown }).notificationId : undefined;
      if (typeof rawId !== "string" || !/^ntf_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId)) return;
      if (activatedNotificationIds.has(rawId)) return;
      // 宿主解析：通知路由在发送时把一次性解析器登记到同一 app.locals，点击只交回不透明 ID。
      const resolveNotificationTarget = (app.locals as { consumeNotificationActivation?: (id: string) => { directory: string; session: string } | undefined }).consumeNotificationActivation;
      if (typeof resolveNotificationTarget !== "function") return;
      let target: { directory: string; session: string } | undefined;
      try { target = resolveNotificationTarget(rawId); }
      catch (error) { console.warn("通知目标解析失败：", error); return; }
      if (!target) return;
      activatedNotificationIds.add(rawId);
      if (activatedNotificationIds.size > 256) {
        const oldest = activatedNotificationIds.values().next().value;
        if (oldest) activatedNotificationIds.delete(oldest);
      }
      // 派发的是宿主解析好的目标，不做任意 URL 导航。
      mainWindow.webview.executeJavascript(`window.dispatchEvent(new CustomEvent("easyvideogen:notification-activation", { detail: ${JSON.stringify({ target })} }));`);
    });
    let isShowing = false;
    const updater = process.platform === "win32" ? createWindowsUpdater(PATHS.RESOURCES_FOLDER, Utils as unknown as Parameters<typeof createWindowsUpdater>[1]) : Updater;
    app.locals.desktop = {
      openUrl,
      showNotification(options) {
        // ACT: 通知只透传标题/正文/静默与不透明一次性 ID；点击激活由系统事件回传该 ID，不拼路径或 URL。
        const notification = options as { title: string; body?: string; silent?: boolean; notificationId?: string };
        Utils.showNotification({
          title: notification.title,
          ...(notification.body !== undefined ? { body: notification.body } : {}),
          ...(notification.silent !== undefined ? { silent: notification.silent } : {}),
          ...(notification.notificationId ? { notificationId: notification.notificationId } : {}),
        } as Parameters<typeof Utils.showNotification>[0]);
      },
      showItemInFolder: Utils.showItemInFolder,
      readClipboardText: Utils.clipboardReadText,
      readClipboardImage: Utils.clipboardReadImage,
      writeClipboardImage: Utils.clipboardWriteImage,
      writeClipboardText: Utils.clipboardWriteText,
      selectSaveFile,
      saveFile,
      saveWorkspaceFile,
      async selectDirectory() {
        const [path] = await Utils.openFileDialog({ canChooseFiles: false, canChooseDirectory: true, allowsMultipleSelection: false });
        return path || null;
      },
      async ready(failed = false) {
        if (isClosing) return;
        if (!isShowing) {
          if (splash) {
            await splash.finish();
            if (isClosing || !splash) return;
            mainWindow.show();
            splash.close();
            splash = undefined;
          }
          isShowing = true;
          if (process.platform === "darwin") {
            // ACT: 窗口被完全遮挡约 8 分钟后 WebKit 会挂起页面 JS，画布工具调用随之卡住直到超时。
            try {
              if (keepMacWebViewsActive(resolve(PATHS.VIEWS_FOLDER, "../startup")) === 0) console.warn("未找到需要关闭挂起的 WKWebView");
            } catch (error) {
              console.warn("关闭 WKWebView 后台挂起失败：", error);
            }
          }
          // ACT: 安装器已完成注册；更新后的修复仅首次展示时执行，不阻塞主窗口。
          void restoreInstallRegistration(installDirectory);
        }
        if (failed) {
          if (process.platform === "win32") confirmWindowsUpdateStartup(PATHS.RESOURCES_FOLDER, true);
          else await (Updater as DesktopRuntime["updater"]).confirmStartup?.(true);
          deliverInstall = undefined;
          return;
        }
        deliverInstall = request => {
          mainWindow.unminimize();
          mainWindow.show();
          mainWindow.activate();
          mainWindow.webview.executeJavascript(`window.dispatchEvent(new CustomEvent("easyvideogen:install-plugin", { detail: ${JSON.stringify(request)} }));`);
        };
        while (pendingInstalls.length) {
          deliverInstall(pendingInstalls[0]!);
          pendingInstalls.shift();
        }
        if (process.platform === "win32") confirmWindowsUpdateStartup(PATHS.RESOURCES_FOLDER);
        else await (Updater as DesktopRuntime["updater"]).confirmStartup?.();
      },
      // ACT: Windows 使用两阶段退出；Intel Mac 由兼容入口适配 1.18.1 更新器。
      updater: {
        ...updater,
        async applyUpdate() {
          if (!await confirmQuit()) throw new Error(t`更新重启已取消`);
          // ACT: 只批准这次更新调用链中的退出；普通关闭仍需确认，更新失败后不会留下全局放行状态。
          await quitApproval.run(true, () => updater.applyUpdate());
        },
      },
    } satisfies DesktopRuntime;
    if (process.platform === "win32") {
      // ACT: Electrobun 2.0.1 未设置 Windows 窗口图标，复用构建产物中的应用 ICO。
      const user32 = dlopen("user32.dll", {
        LoadImageW: { args: ["ptr", "ptr", "u32", "i32", "i32", "u32"], returns: "ptr" },
        SendMessageW: { args: ["ptr", "u32", "u64", "ptr"], returns: "ptr" },
        GetDpiForWindow: { args: ["ptr"], returns: "u32" },
        GetSystemMetricsForDpi: { args: ["i32", "u32"], returns: "i32" },
        DestroyIcon: { args: ["ptr"], returns: "i32" },
        GetAsyncKeyState: { args: ["i32"], returns: "i16" },
      });
      const native = user32.symbols;
      isControlHeld = () => Boolean(native.GetAsyncKeyState(0x11) & 0x8000);
      const window = mainWindow.ptr;
      const dpi = native.GetDpiForWindow(window);
      const iconPath = Buffer.from(`${resolve(PATHS.RESOURCES_FOLDER, "app.ico")}\0`, "utf16le");
      // ICON_SMALL / ICON_BIG，各自使用当前窗口 DPI 对应的系统尺寸。
      const icons = [49, 11].map((metric) => native.LoadImageW(
        null, ptr(iconPath), 1, native.GetSystemMetricsForDpi(metric, dpi), native.GetSystemMetricsForDpi(metric + 1, dpi), 0x10,
      ));
      const closeIcons = () => {
        clearTimeout(navigationTimer);
        for (const icon of icons) if (icon) native.DestroyIcon(icon);
        user32.close();
      };
      if (icons.some((icon) => !icon)) {
        closeIcons();
        throw new Error(t`无法加载主窗口图标`);
      }
      icons.forEach((icon, type) => native.SendMessageW(window, 0x80, type, icon));
      mainWindow.on("close", closeIcons);
    }
    mainWindow.on("close", () => {
      void connection.close().catch(error => console.error("桌面服务关闭失败：", error));
      void closeBrowsers().catch(error => console.error("浏览器关闭失败：", error));
      isClosing = true;
      deliverInstall = undefined;
      pendingInstalls.length = 0;
      splash?.close();
      splash = undefined;
    });
    function saveRuntime(port: number) {
      if (process.platform === "win32") {
        // ACT: 启动时记录端口，启动器通过 PID 忽略已退出进程留下的记录。
        writeAtomicSync(resolve(PATHS.RESOURCES_FOLDER, "desktopRuntime.json"), JSON.stringify({ pid: process.pid, port }));
      }
    }
    saveRuntime(connection.port);
    // ACT: 网关（createApp + 端口监听）就绪后启动工作台调度；关闭窗口不停，只有确认退出才停。
    await (await import("@easyvideogen/server/workbench")).start().catch(error => console.error("工作台调度启动失败：", error));
    function getNavigationRules(port: number) {
      return ["^http://*", "^https://*", `http://127.0.0.1:${port}/*`];
    }
  } catch (error) {
    isClosing = true;
    await desktopConnection?.close().catch(error => console.error("桌面服务关闭失败：", error));
    splash?.close();
    console.error("桌面启动失败：", error);
    if (process.platform === "win32") {
      try { confirmWindowsUpdateStartup(PATHS.RESOURCES_FOLDER, true); }
      catch (resultError) { console.error("更新启动结果写入失败：", resultError); }
    }
    Utils.quit(1);
  }
}

const nativeHostOrigin = process.argv.find(argument => argument.startsWith("chrome-extension://"));
if (process.argv.includes("--native-host") || nativeHostOrigin) {
  // ACT: 只在本机显式配对后进入 stdio 原生宿主模式；不创建主窗口、不监听调试端口。
  void import("./browserHost").then(async ({ runNativeHostFromProcess }) => {
    const installDirectory = resolve(PATHS.RESOURCES_FOLDER, process.platform === "darwin" ? "../../.." : "../..");
    const dataDirectory = process.env.EASYVIDEOGEN_DATA_DIR ?? resolve(installDirectory, "data");
    const summary = await runNativeHostFromProcess({ dataDirectory, origin: nativeHostOrigin, hostPath: process.execPath });
    if (!summary.started) process.exitCode = 1;
  }).catch(error => {
    console.error("原生宿主启动失败：", error);
    process.exit(1);
  });
} else {
  void start();
}
