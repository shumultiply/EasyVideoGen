import axios from "axios";
import * as vue from "vue";
import * as elementPlus from "element-plus";
import * as i18n from "@easyvideogen/i18n/vue";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { saveSettings, settings } from "@/stores/settings";
import { defineExt, type ExtDefinition, type ExtResource } from "@easyvideogen/ext-scaffold/runtime";

export type InstalledExtension = Omit<ExtDefinition, "load"> & { name: string; enabled: boolean; url: string; version: string; revision?: string; loadError?: string; config?: Record<string, unknown> };
const host = window as typeof window & { easyvideogenExts?: Record<string, ExtDefinition> };
Object.assign(host, { easyvideogenExtHost: { vue, elementPlus, i18n } });
const requests = new Map<string, Promise<ExtDefinition>>();
const scriptQueues = new Map<string, Promise<unknown>>();
const configSaves = new Map<string, Promise<void>>();
let installed: Promise<InstalledExtension[]> | undefined;
let revision = 0;
let configRevision = 0;
const configChanges = new Map<string, { revision: number; config: Record<string, unknown> }>();
const definitions = vue.shallowRef<InstalledExtension[]>([]);
export const extensionAssociations = vue.computed<Record<string, string>>(() => {
  const value = settings.value.documentExtensions;
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
});

export async function setExtensionAssociation(suffix: string, id?: string) {
  if (id) {
    const extensions = await listExtensions();
    if (!extensions.some(extension => extension.id === id && extension.enabled && !extension.loadError
      && (suffix === "canvasNode" ? extension.resourceKind === "canvasNode" : extension.resourceKind === "file" && extension.extensions.includes(suffix)))) {
      throw new Error("所选扩展未启用或不支持此文件类型");
    }
  }
  await saveSettings(current => {
    const previous = current.documentExtensions;
    const associations = previous && typeof previous === "object" && !Array.isArray(previous) ? { ...previous } : {};
    if (id) Object.assign(associations, { [suffix]: id });
    else Reflect.deleteProperty(associations, suffix);
    return { documentExtensions: associations };
  });
}

function invalidateExtensions() {
  installed = undefined;
  requests.clear();
  revision++;
}

export function listExtensions(refresh = false): Promise<InstalledExtension[]> {
  if (refresh) invalidateExtensions();
  if (!installed) {
    const requestedRevision = revision;
    const requestedConfigRevision = configRevision;
    installed = axios.get<{ data: InstalledExtension[] }>("/api/ext/list", { headers: { "x-easyvideogen-workspace": "1" } })
      .then(({ data }): InstalledExtension[] | Promise<InstalledExtension[]> => {
        if (requestedRevision !== revision) return listExtensions();
        definitions.value = data.data.map(extension => {
          const change = configChanges.get(extension.id);
          return change && change.revision > requestedConfigRevision ? { ...extension, config: change.config } : extension;
        });
        for (const [id, change] of configChanges) if (change.revision <= requestedConfigRevision) configChanges.delete(id);
        return definitions.value;
      }).catch(error => {
        if (requestedRevision !== revision) return listExtensions();
        installed = undefined;
        throw error;
      });
  }
  return installed.then(() => definitions.value);
}

function loadExtension(extension: InstalledExtension) {
  const requestedRevision = revision;
  const key = JSON.stringify([extension.id, extension.url, extension.version, extension.revision, requestedRevision]);
  let request = requests.get(key);
  if (!request) {
    // 同一 ID 的脚本依次执行，避免旧网络请求最后到达时覆盖新版全局导出和样式。
    request = (scriptQueues.get(extension.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (requestedRevision !== revision) throw new Error("文件扩展已更新，请重新打开");
      const url = new URL(extension.url, window.location.href);
      if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/ext/")) {
        throw new Error("扩展脚本地址无效");
      }
      url.searchParams.set("revision", `${extension.revision ?? extension.version}-${requestedRevision}`);
      const response = await fetch(url.href);
      if (!response.ok) throw new Error(`扩展加载失败：${extension.displayName}（HTTP ${response.status}）`);
      const code = await response.text();
      if (code.includes("easyvideogenTiptapHost")) await import("@/lib/tiptapHost");
      if (requestedRevision !== revision) throw new Error("文件扩展已更新，请重新打开");
      return new Promise<ExtDefinition>((resolve, reject) => {
        const script = document.createElement("script");
        script.src = url.href;
        script.onload = () => {
          script.remove();
          try {
            if (requestedRevision !== revision) throw new Error("文件扩展已更新，请重新打开");
            const definition = host.easyvideogenExts?.[extension.id];
            if (!definition || definition.id !== extension.id) throw new Error("扩展没有导出对应组件");
            resolve(defineExt(definition));
          } catch (error) { reject(error); }
        };
        script.onerror = () => { script.remove(); reject(new Error(`扩展加载失败：${extension.displayName}`)); };
        delete host.easyvideogenExts?.[extension.id];
        document.head.append(script);
      });
    }).catch(error => { requests.delete(key); throw error; });
    scriptQueues.set(extension.id, request.then(() => {}, () => {}));
    requests.set(key, request);
  }
  return request;
}

// ACT: 兜底只认明确的文本后缀集合；md 仍交给 ext-md，图片/音视频等按原扩展匹配，未知后缀与二进制不猜文本。
const textFallbackExtensions = new Set([
  "html", "htm", "xhtml",
  "css", "scss", "less",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "json5",
  "otio", "fcpxml", "edl", "mlt", "srt", "vtt", "ass", "ssa",
  "sh", "bash", "zsh", "ps1", "bat", "cmd", "py", "rb", "rs", "go", "java", "kt", "c", "h", "cc", "cpp", "hpp", "cs", "php", "lua", "sql",
]);
const plainTextExtensionId = "ext-txt";
// ACT: 无扩展名文本确认复用正文读取的同一份快照校验（UTF-8/带 BOM 的 UTF-16 且不含 NUL），上限与读取接口一致。
const plainTextConfirmMaxBytes = 20 * 1024 * 1024;

/** 取工作区相对路径文件名的扩展名；无扩展名（含 .gitignore 这类仅以点开头的文件名）返回空串。 */
export function resourceExtension(path: string) {
  const name = path.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

export async function extensionCandidates(resource: ExtResource) {
  await listExtensions();
  const matched = matchingExtensions(resource);
  if (matched.length || resource.kind !== "file" || resourceExtension(resource.path)) return matched;
  // 无扩展名文件只有确认是文本时才回退到纯文本扩展，未确认的二进制仍保持“无扩展”。
  return matchingExtensions(resource, await isConfirmedPlainText(resource));
}

function matchingExtensions(resource: ExtResource, confirmedPlainText = false) {
  const suffix = resource.kind === "canvasNode" ? "" : resourceExtension(resource.path);
  const matched = definitions.value.filter(extension => extension.enabled && !extension.loadError && extension.resourceKind === resource.kind
    && (resource.kind === "canvasNode" || extension.extensions.includes(suffix)));
  if (matched.length || resource.kind !== "file") return matched;
  if (!textFallbackExtensions.has(suffix) && (suffix || !confirmedPlainText)) return [];
  return definitions.value.filter(extension => extension.enabled && !extension.loadError && extension.resourceKind === "file"
    && extension.id === plainTextExtensionId && extension.text === true);
}

async function isConfirmedPlainText(resource: ExtResource) {
  try {
    await useWorkspaceFiles(resource.directory).readTextSnapshot(resource.path, { maxBytes: plainTextConfirmMaxBytes });
    return true;
  } catch {
    return false;
  }
}

export function extensionIcon(resource: ExtResource) {
  const candidates = matchingExtensions(resource);
  const key = resource.kind === "canvasNode" ? "canvasNode" : resourceExtension(resource.path);
  return (candidates.find(extension => extension.id === extensionAssociations.value[key]) ?? (candidates.length === 1 ? candidates[0] : undefined))?.icon;
}

export function extensionConfig(id: string) {
  return definitions.value.find(extension => extension.id === id)?.config ?? configChanges.get(id)?.config ?? {};
}

export function extensionRevision(id: string) {
  const extension = definitions.value.find(extension => extension.id === id);
  return extension?.revision ?? extension?.version;
}

export function updateExtensionConfig(id: string, config: Record<string, unknown>) {
  configChanges.set(id, { revision: ++configRevision, config });
  definitions.value = definitions.value.map(extension => extension.id === id ? { ...extension, config } : extension);
}

export function saveExtensionConfig(name: string, config: Record<string, unknown>) {
  const snapshot = structuredClone(vue.toRaw(config));
  const saving = (configSaves.get(name) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const { data } = await axios.put<{ data: Record<string, unknown> }>("/api/ext/save", { name, config: snapshot }, { headers: { "x-easyvideogen-workspace": "1" } });
    window.dispatchEvent(new CustomEvent("easyvideogen:ext-config-updated", { detail: { name, config: data.data } }));
  });
  configSaves.set(name, saving);
  return saving;
}

function extensionsUpdated() {
  invalidateExtensions();
  void listExtensions().catch(() => {});
}

function configUpdated(event: Event) {
  const detail = (event as CustomEvent<{ name?: unknown; config?: unknown }>).detail;
  if (typeof detail?.name === "string" && detail.config && typeof detail.config === "object" && !Array.isArray(detail.config)) {
    updateExtensionConfig(detail.name, detail.config as Record<string, unknown>);
  }
}

window.addEventListener("easyvideogen:ext-updated", extensionsUpdated);
window.addEventListener("easyvideogen:ext-config-updated", configUpdated);
import.meta.hot?.dispose(() => {
  window.removeEventListener("easyvideogen:ext-updated", extensionsUpdated);
  window.removeEventListener("easyvideogen:ext-config-updated", configUpdated);
});

export async function resolveExtension(resource: ExtResource, id: string): Promise<ExtDefinition> {
  const candidates = await extensionCandidates(resource);
  // ACT: 设置里残留旧扩展 ID 时回退到当前可用候选，避免直接报「未启用扩展」。
  const extension = candidates.find(item => item.id === id) ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!extension) {
    if (!candidates.length) throw new Error(`尚未启用支持此文件的扩展，请到插件市场安装或启用：${resource.label}`);
    throw new Error(`支持此文件的扩展有多个，请选择一个打开：${resource.label}`);
  }
  return defineExt({ ...extension, load: async () => (await loadExtension(extension)).load() });
}

export type ExtensionPick = (resource: ExtResource, options: InstalledExtension[], defaultId?: string) => Promise<{ id: string; makeDefault: boolean } | undefined>;

/** 选择文档扩展：关联仍有效时保留用户手选；关联已失效时单候选直接打开并纠正，多候选只弹一次选择。 */
export async function selectExtension(resource: ExtResource, input: { force: boolean; pick: ExtensionPick }): Promise<ExtDefinition | undefined> {
  const options = await extensionCandidates(resource);
  if (!options.length) throw new Error(`尚未启用支持此文件的扩展，请到插件市场安装或启用：${resource.label}`);
  const key = resource.kind === "canvasNode" ? "canvasNode" : resourceExtension(resource.path);
  const associations = settings.value.documentExtensions as Record<string, string> | undefined;
  const associatedId = typeof associations?.[key] === "string" ? associations[key] : undefined;
  const defaultId = options.find(option => option.id === associatedId)?.id;
  // ACT: 关联指向已失效/旧扩展时，单候选直接用并写回新关联；多候选再弹出选择。
  if (!input.force && !defaultId && associatedId && options.length === 1) {
    settings.value.documentExtensions = { ...associations, [key]: options[0]!.id };
    return resolveExtension(resource, options[0]!.id);
  }
  if (!input.force && (defaultId || options.length === 1)) return resolveExtension(resource, defaultId ?? options[0]!.id);
  const choice = await input.pick(resource, options, defaultId);
  if (!choice) return;
  if (choice.makeDefault) settings.value.documentExtensions = { ...associations, [key]: choice.id };
  return resolveExtension(resource, choice.id);
}
