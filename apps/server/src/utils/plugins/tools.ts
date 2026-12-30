import { t, translateMessage, validationOptions } from "@/lib/i18n";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "@easyvideogen/file";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as zod from "zod";
import { toolMetadataSchema, toolNameSchema, type ToolMetadata, type ToolPlugin } from "@easyvideogen/tools-scaffold/runtime";
import { timelinePureEditNames } from "@easyvideogen/node-shared/timeline";
import conf from "@/utils/conf";

export { toolNameSchema } from "@easyvideogen/tools-scaffold/runtime";

const { z } = zod;

// ACT: 工具复用宿主 Zod 4；虚拟模块不依赖安装目录中的 node_modules。
Bun.plugin({
  name: "toolHost",
  setup(build) {
    build.module("easyvideogen:tool-zod", () => ({ exports: zod, loader: "object" }));
  },
});

export const toolsDirectory = resolve(dirname(conf.path), "tools");

export function parseTool(source: string, name: string) {
  let metadata: zod.infer<typeof toolMetadataSchema>;
  try {
    const header = source.match(/^\/\*! easyvideogenTool:([^\r\n]*) \*\/(?:\r?\n|$)/)?.[1];
    metadata = toolMetadataSchema.parse(JSON.parse(header ?? ""));
    if (metadata.name !== name) throw new Error("name");
  } catch {
    throw Object.assign(new Error("工具元数据无效，或文件名与工具名称不一致"), { status: 400 });
  }
  // ACT: 插件只能贡献共享命令目录里的原生命令；未知命令在安装/读取时失败，避免运行时才炸或绕过事务。
  for (const action of metadata.timelineActions) {
    if (action.command && !(timelinePureEditNames as readonly string[]).includes(action.command.name)) {
      throw Object.assign(new Error(`时间轴动作 ${action.id} 引用了未知时间轴命令：${action.command.name}`), { status: 400 });
    }
  }
  const client = parseToolClient(source);
  if (metadata.components.length && !client) throw Object.assign(new Error("工具声明了组件但缺少客户端界面"), { status: 400 });
  return { metadata, client };
}

function parseToolClient(source: string) {
  const line = source.split(/\r?\n/, 2)[1];
  if (!line?.startsWith("/*! easyvideogenToolClient:")) return;
  try {
    const data = line.match(/^\/\*! easyvideogenToolClient:([^\r\n]*) \*\/$/)?.[1];
    const client = z.strictObject({ code: z.string().min(1).refine(code => !!code.trim()), css: z.string() }).parse(JSON.parse(data ?? ""));
    new Bun.Transpiler({ loader: "js" }).scan(client.code);
    return client;
  } catch {
    throw Object.assign(new Error("工具客户端界面格式或脚本语法无效"), { status: 400 });
  }
}

export async function readTool(name: string, directory = toolsDirectory) {
  toolNameSchema.parse(name, validationOptions());
  const path = resolve(directory, `${name}.tool.js`);
  const file = await lstat(path);
  if (!file.isFile()) throw Object.assign(new Error("工具文件无效"), { status: 400 });
  if (file.size > 20 * 1024 * 1024) throw Object.assign(new Error("工具文件不能超过 20 MB"), { status: 400 });
  const source = await readFile(path, "utf8");
  return { path, source, revision: createHash("sha256").update(source).digest("hex"), ...parseTool(source, name), installedAt: conf.get("pluginInstalledAt", {})[`tool:${name}`] ?? file.mtimeMs };
}

export function getToolConfig(metadata: ToolMetadata): Record<string, unknown> {
  const defaults = Object.fromEntries(metadata.configRules
    .filter(rule => typeof rule.field === "string" && rule.value !== undefined)
    .map(rule => [rule.field, rule.value]));
  const saved = conf.get("toolConfigs", {});
  const config = { ...defaults, ...(Object.hasOwn(saved, metadata.name) ? saved[metadata.name] : {}) };
  // ACT: 联网搜索插件本身是通用的（DuckDuckGo / DeepSeek 官方搜索 / Tavily），
  // 用户未单独配置搜索 Key、又已配置官方 DeepSeek Key 时，复用该 Key 作为默认搜索服务，
  // 避免 DuckDuckGo 在部分网络不可用导致主 Agent 完全无法联网；用户显式配置永远优先。
  if (metadata.name === "webSearch") {
    const ownKey = typeof (saved as Record<string, unknown>)?.[metadata.name] === "object"
      ? ((saved as Record<string, Record<string, unknown>>)[metadata.name]?.apiKey)
      : undefined;
    const provider = config.provider;
    if ((provider === undefined || provider === "duckduckgo") && (typeof ownKey !== "string" || !ownKey.trim())) {
      const officialKey = configuredOfficialDeepSeekKey();
      if (officialKey) {
        config.provider = "deepseek";
        config.apiKey = officialKey;
      }
    }
  }
  return config;
}

/** 已在模型设置里填写的官方 DeepSeek Key（仅 api.deepseek.com 官方端点）。 */
function configuredOfficialDeepSeekKey(): string | undefined {
  const providers = conf.get("settings", {}) as { customProviders?: unknown };
  if (!Array.isArray(providers.customProviders)) return undefined;
  for (const item of providers.customProviders) {
    if (!item || typeof item !== "object") continue;
    const provider = item as { apiUrl?: unknown; apiKey?: unknown };
    if (typeof provider.apiUrl !== "string" || typeof provider.apiKey !== "string" || !provider.apiKey.trim()) continue;
    try {
      if (new URL(provider.apiUrl).hostname === "api.deepseek.com") return provider.apiKey.trim();
    } catch { /* 非法 URL 忽略 */ }
  }
  return undefined;
}

export async function listTools() {
  const files = await readdir(toolsDirectory, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  return Promise.all(files.filter(file => file.isFile() && /^[a-z][a-zA-Z0-9]*\.tool\.js$/.test(file.name))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(async file => {
      const name = file.name.slice(0, -8);
      const enabled = !files.some(entry => entry.name === `${name}.disabled`);
      try {
        const { metadata, revision, installedAt } = await readTool(name);
        return { ...metadata, enabled, config: getToolConfig(metadata), revision, installedAt, loadError: "" };
      } catch (err) {
        const loadError = translateMessage(err instanceof Error ? err.message : "工具文件无法读取");
        return { name, version: "", displayName: name, description: loadError, author: "", github: "", components: [], configRules: [], enabled, config: {}, revision: "", installedAt: conf.get("pluginInstalledAt", {})[`tool:${name}`] ?? 0, loadError };
      }
    }));
}

export async function loadTool(name: string, directory = toolsDirectory) {
  const { path, metadata } = await readTool(name, directory);
  // ACT: 工具是可信的服务端代码，不是沙箱；安装成功后由安装器清除模块缓存。
  const { default: plugin } = await import(pathToFileURL(path).href) as { default: ToolPlugin };
  if (typeof plugin?.createTools !== "function" || typeof plugin.validateConfig !== "function") {
    throw Object.assign(new Error(t`${metadata.displayName} 未导出有效的工具插件`), { status: 400 });
  }
  return { plugin, metadata };
}

export function validateToolConfig(plugin: ToolPlugin, config: Record<string, unknown>) {
  try {
    return plugin.validateConfig(config);
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error("工具配置无效"), { status: 400 });
  }
}
