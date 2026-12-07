import logger from "morgan";
import express from "express";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { readFile, readdir } from "@easyvideogen/file";
import type { Request, Response, NextFunction } from "express";
import buildRoute from "@/core";
import { errorFromCause } from "@/lib/responseFormat";
import desktopRequest from "@/lib/desktop";
import { getRuntimePlatform } from "@/lib/platform";
import initializePlugins, { contentRevision, directoryContentRevision, initializeSkillContent } from "@/utils/plugins/initialize";
import { builtInMediaProviderFiles as autoInstallProviders } from "@/utils/media/builtinProviders";
import { languageRequest, resolveRequestLocale, runWithLocale, setLocaleFallback, translateError, translateMessage } from "@/lib/i18n";
import { detectLocale, normalizeLocale } from "@easyvideogen/i18n";
// ACT: 已下线内置供应商按最后已知内容哈希受控清理；用户自改过的 sora2.ts 保留，避免误删自定义同名供应商。
const retiredProviders = [{ name: "sora2.ts", sha256: "f1382e4d2dc6f9184f90f748d5c9a2bc39728d7ceaaa2c8127d223b03152bf6d" }];

async function directoryRevision(sourceDirectory: string) {
  const entries = await readdir(sourceDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  return createHash("sha256").update(entries.sort().join("\0")).digest("hex");
}

function launchStamp() {
  const now = new Date().toISOString().replace(/[-:T]/g, "");
  return `${now.slice(0, 8)}-${now.slice(8, 14)}`;
}

// ACT: 进程级兜底注册在 createApp 而不是 standalone 入口，独立服务与桌面端宿主同样被覆盖。
// 未捕获异常后进程状态不可信，记录后以非零状态退出交由宿主/监管重启；
// unhandledRejection 多为浮动 Promise，只记录不退出。
let processHandlersInstalled = false;
function installProcessErrorHandlers() {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;
  process.on("uncaughtException", error => {
    console.error("[uncaughtException]", error);
    process.exit(1);
  });
  process.on("unhandledRejection", reason => console.error("[unhandledRejection]", reason));
}

export async function createApp({
  webRoot,
  appVersion = "",
  dataDirectory,
  toolsRoot,
  nodesRoot,
  extRoot,
  providersRoot,
  skillsRoot,
  agentsRoot,
  pluginRevision,
}: {
  webRoot: string;
  appVersion?: string;
  dataDirectory?: string;
  toolsRoot?: string;
  nodesRoot?: string;
  extRoot?: string;
  providersRoot?: string;
  skillsRoot?: string;
  agentsRoot?: string;
  pluginRevision?: string;
}) {
  // conf 由下方的路由动态加载，必须先确定整个进程共用的数据目录。
  installProcessErrorHandlers();
  if (dataDirectory) process.env.EASYVIDEOGEN_DATA_DIR = resolve(dataDirectory);
  if (process.env.EASYVIDEOGEN_DATA_DIR) {
    const { migrateLegacyIdentityOnce } = await import("@/upgrade/legacyIdentityMigrate");
    const migration = await migrateLegacyIdentityOnce(resolve(process.env.EASYVIDEOGEN_DATA_DIR));
    if (migration.migrated || migration.detail !== "noop") {
      console.log(`[legacyIdentityMigrate] migrated=${migration.migrated} ${migration.detail}`);
    }
  }
  const { default: conf, bumpSettingsRevision } = await import("@/utils/conf");
  const { initializeNetwork } = await import("@/utils/network");
  await initializeNetwork();
  setLocaleFallback(() => normalizeLocale((conf.get("settings", {}).ui as { language?: unknown } | undefined)?.language)
    ?? detectLocale([Intl.DateTimeFormat().resolvedOptions().locale]));
  // ACT: 内置工具/节点按源文件内容指纹同步，Develop 与发行版行为一致；仅清单内文件会被比对和覆盖。
  const toolPattern = /^[a-z][a-zA-Z0-9]*\.tool\.js$/;
  const nodePattern = /^[a-z][a-zA-Z0-9]*\.umd\.js$/;
  if (dataDirectory && toolsRoot)
    await initializePlugins(resolve(dataDirectory, "tools"), toolsRoot, toolPattern, await contentRevision(toolsRoot, toolPattern));
  if (dataDirectory && nodesRoot)
    await initializePlugins(resolve(dataDirectory, "nodes"), nodesRoot, nodePattern, await contentRevision(nodesRoot, nodePattern));
  if (dataDirectory && extRoot) {
    const { default: initializeExt } = await import("@/utils/plugins/initializeExt");
    await initializeExt(resolve(dataDirectory, "ext"), extRoot, pluginRevision);
  }
  // ACT: 内置媒体供应商随构建同步，其他供应商文件和独立保存的配置保留。
  if (dataDirectory && providersRoot) {
    const sourceDirectory = resolve(providersRoot, "media");
    let providerRevision = pluginRevision;
    if (providerRevision === undefined) {
      const hash = createHash("sha256");
      for (const name of autoInstallProviders) {
        const source = await readFile(resolve(sourceDirectory, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return Buffer.alloc(0);
          throw error;
        });
        hash.update(name).update("\0").update(source).update("\0");
      }
      providerRevision = hash.digest("hex");
    }
    const retired = await initializePlugins(resolve(dataDirectory, "providers"), sourceDirectory, autoInstallProviders, providerRevision, retiredProviders);
    // ACT: 仅在确认删除内置 sora2.ts 后清理其遗留配置，避免残留配置让 UI 仍显示已下线供应商。
    if (retired.includes("sora2.ts")) {
      const settings = conf.get("settings", {}) as Record<string, unknown>;
      let changed = false;
      const configs = settings.mediaProviderConfigs;
      if (configs && typeof configs === "object" && !Array.isArray(configs) && Object.hasOwn(configs, "sora2")) {
        delete (configs as Record<string, unknown>).sora2;
        changed = true;
      }
      const preference = settings.mediaModelPreference;
      if (preference && typeof preference === "object" && !Array.isArray(preference)) {
        const entries = preference as Record<string, unknown>;
        for (const type of ["image", "video", "audio"]) {
          const selected = entries[type];
          if (selected && typeof selected === "object" && !Array.isArray(selected) && (selected as Record<string, unknown>).providerId === "sora2") {
            delete entries[type];
            changed = true;
          }
        }
        // ACT: 音频生成能力已移除，清掉遗留的音频模型偏好，避免设置里留下无法使用的默认模型。
        if (Object.hasOwn(entries, "audio")) {
          delete entries.audio;
          changed = true;
        }
        if (!Object.keys(entries).length) delete settings.mediaModelPreference;
      }
      if (changed) { conf.set("settings", settings); bumpSettingsRevision(); }
    }
  }
  // ACT: 供应商文件就绪后再恢复句柄轮询，保证重启后第一轮查询就能加载到对应适配器。
  if (dataDirectory) {
    const { initializeMediaTasks } = await import("@/utils/media/tasks");
    initializeMediaTasks();
    const { initializeExportTasks } = await import("@/utils/media/exportTasks");
    initializeExportTasks();
  }
  // ACT: 技能按内置目录递归内容指纹逐文件收敛：新增与内容漂移的内置文件随构建校正；覆盖差异文件前先把现有文件备份到数据目录 skillsMigrationBackup/<启动时间戳>，备份失败则不覆盖；目标侧独有的用户技能不动，上游移除的条目不清除。
  if (dataDirectory && skillsRoot) {
    const skillRevision = await directoryContentRevision(skillsRoot);
    if (skillRevision !== undefined)
      await initializeSkillContent(resolve(dataDirectory, "skills"), skillsRoot, skillRevision, resolve(dataDirectory, "skillsMigrationBackup", launchStamp()));
  }
  // ACT: 团队按内置目录名指纹增量同步：新增内置项补进存量安装；force:false 保留用户修改，上游移除的条目不清除。
  if (dataDirectory && agentsRoot) await initializePlugins(resolve(dataDirectory, "agents"), agentsRoot, undefined, await directoryRevision(agentsRoot));
  const app = express();
  app.locals.appVersion = appVersion;
  // ACT: 内置身份取自当前发行包的目录，不依赖作者或安装记录；更新后的同名插件仍属于内置插件。
  app.locals.builtinPlugins = Object.fromEntries(await Promise.all(
    Object.entries({ tool: toolsRoot, node: nodesRoot, ext: extRoot, skill: skillsRoot, agent: agentsRoot }).map(async ([type, root]) => {
      const entries = root ? await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }) : [];
      const pattern = type === "tool" ? /^[a-z][a-zA-Z0-9]*\.tool\.js$/ : type === "ext" ? /^ext-[a-z][a-zA-Z0-9]*\.umd\.js$/ : /^[a-z][a-zA-Z0-9]*\.umd\.js$/;
      const names = entries.filter(entry => type === "skill" || type === "agent" ? entry.isDirectory() : entry.isFile() && pattern.test(entry.name))
        .map(entry => entry.isDirectory() ? entry.name : entry.name.replace(/\.(?:tool|umd)\.js$/, ""));
      return [type, new Set(names)];
    }),
  ));

  if (getRuntimePlatform().development) {
    await buildRoute();
    app.use(logger("dev"));
  }
  // ACT: 不启用 CORS：Web 页面由本应用同源托管，开发态经 Vite 代理转发，不存在跨域调用方；
  // 允许跨域会让任意网页借助无鉴权的本机接口读写工作区文件。
  app.use(languageRequest);
  // ACT: 全局跨站防线改用非标准请求头，不比对 Origin 与 Host：反代改写 Host 时原比对会误伤正常部署。
  // 浏览器跨站带自定义头必先 CORS 预检，本服务不返回 CORS 头，预检失败即拦截；两者皆空的脚本请求
  // 由自定义头缺失一并拒绝。放在 body 解析之前，跨站大包不会先被读进内存。
  const { isAppRequest } = await import("@/utils/mcp/control");
  app.use("/api", (request, _response, next) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return next();
    if (!isAppRequest(request)) return next(Object.assign(new Error("只允许 EasyVideoGen 页面发起写请求"), { status: 403 }));
    next();
  });
  app.use("/a2a", express.json({ limit: "2mb" }));
  app.use(["/api/workspaces/files/write", "/api/assets/save"], express.raw({ type: "application/octet-stream", limit: "100mb" }));
  app.use(express.json({ limit: "100mb" }));
  app.use(express.urlencoded({ extended: true, limit: "100mb" }));
  app.use("/api/desktop", desktopRequest);

  const router = await import("@/router");
  router.default(app);
  const [{ createMcpRouter }, { getMcpTools }, { authorizeMcp }, { skillResources }] = await Promise.all([
    import("@easyvideogen/mcp"),
    import("@/utils/mcp/tools"),
    import("@/utils/mcp/control"),
    import("@/utils/mcp/resources"),
  ]);
  app.use("/mcp", createMcpRouter({ getTools: getMcpTools, authorize: authorizeMcp, resources: skillResources,
    runInRequest: (request, operation) => runWithLocale(resolveRequestLocale(request.get("accept-language")), operation),
    translate: translateMessage,
    translateError,
  }));
  const { createA2aRouter } = await import("@/agent/a2a");
  app.use("/a2a", createA2aRouter());
  app.use(express.static(webRoot));

  // 错误处理
  app.use((err: Error & { status?: number }, request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) return next(err);
    // ACT: 4xx 是预期业务错误只记一行；5xx 打印 stack 字符串。不直接打印 Error 对象，避免运行时附带整行打包源码的代码帧刷屏。
    const status = typeof err.status === "number" ? err.status : 500;
    if (status >= 500) console.error(`[${request.method} ${request.path}]`, err.stack ?? err.message);
    else console.warn(`[${request.method} ${request.path}] ${status} ${err.message}`);
    const body = errorFromCause(err);
    response.status(body.code).json(body);
  });

  return app;
}
