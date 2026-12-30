import axios from "axios";
import { ElMessage } from "element-plus";
import { actualPlatform } from "./platform";
import { shallowRef, toValue, type MaybeRefOrGetter } from "vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { registerApiLanguage } from "@/lib/i18n";

type WorkspaceEntry = { name: string; path: string; type: "file" | "directory"; size?: number; mtimeMs?: number };
/** Agent 发起的保存必须携带桥接操作身份；服务端在同一文件锁内复核账本、目标与基线后才落盘。 */
export type WorkspaceWriteAuthority = {
  opId: string;
  executorGeneration: number;
  kind: "canvas" | "timeline";
  sessionFile?: string;
  /** ACT: 下发时冻结的文档基线；有则身份写必须用它做 CAS，不能改用本地可能已被无身份保存推进过的 revision。 */
  expectedRevision?: string;
};
function authorityParams(authority: WorkspaceWriteAuthority | undefined) {
  return authority
    ? { opId: authority.opId, executorGeneration: String(authority.executorGeneration), kind: authority.kind, ...(authority.sessionFile ? { sessionFile: authority.sessionFile } : {}) }
    : {};
}
export type TextSnapshot = { text: string; revision: string; encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" };
/** ACT: 分支画布在 `.agent` 内部记录里，读取必须带所属会话/清单归属，不能按路径猜。 */
export type AlternativeCanvasContext = { sessionFile?: string; manifestPath?: string };
const alternativeCanvasContexts = new Map<string, AlternativeCanvasContext>();
const client = axios.create({ baseURL: "/api/workspaces/files", headers: { "x-easyvideogen-workspace": "1" } });
registerApiLanguage(client);
const fileUrls = new Map<string, { directory: string; path: string; url: Promise<string>; users: number }>();
const mkdirRequests = new Map<string, Promise<void>>();

function cachePath(path: string) {
  return path.replaceAll("\\", "/").split("/").filter(part => part && part !== ".").join("/").toLowerCase();
}

/** 登记某分支画布的会话/清单归属；由打开分支的 alternatives 上下文提供，随后 canvasHost/canvasMenu 的读取才能走领域接口。 */
export function rememberAlternativeCanvasContext(directory: string, path: string, context: AlternativeCanvasContext) {
  alternativeCanvasContexts.set(`${cachePath(directory)}\u0000${cachePath(path)}`, context);
}

export function isAlternativeCanvasDocument(path: string) {
  const normalized = cachePath(path);
  return normalized.startsWith(".agent/alternatives/") && normalized.endsWith("/canvas.json");
}

/** 是否已登记该分支画布的领域读取归属；用于刷新时等会话/面板补登记后再读，避免误判成无归属。 */
export function hasAlternativeCanvasContext(directory: string, path: string) {
  return alternativeCanvasContexts.has(canvasPathKey(directory, path));
}

/**
 * ACT: 会话刷新时“自动重开绑定的分支画布”与画布菜单“恢复上次画布”可能同时发生，
 * 两边各自装载会挂出两个同路径画布实例。这里登记正在自动打开的分支，让画布菜单让出这一次装载。
 */
const alternativeCanvasOpenings = new Set<string>();
function canvasPathKey(directory: string, path: string) {
  return `${cachePath(directory)}\u0000${cachePath(path)}`;
}
export function beginAlternativeCanvasOpen(directory: string, path: string) {
  alternativeCanvasOpenings.add(canvasPathKey(directory, path));
}
export function endAlternativeCanvasOpen(directory: string, path: string) {
  alternativeCanvasOpenings.delete(canvasPathKey(directory, path));
}
export function isAlternativeCanvasOpening(directory: string, path: string) {
  return alternativeCanvasOpenings.has(canvasPathKey(directory, path));
}

/**
 * ACT: 当前会话已加载清单里的分支画布，只作为画布菜单的打开入口。
 * 这不是授权：打开/保存时仍由服务端按会话/清单成员精确校验，普通 .agent 路径不会因此可读写。
 */
export type AlternativeBranchCanvasEntry = {
  directory: string;
  sessionFile?: string;
  manifestPath?: string;
  branchId: string;
  title: string;
  canvasPath: string;
};
const alternativeBranchCanvases = shallowRef<AlternativeBranchCanvasEntry[]>([]);
/** 当前发布清单的会话身份；画布菜单只展示当前活动会话的分支画布，避免多个会话互相覆盖。 */
let alternativeBranchCanvasOwner = "";
export function setAlternativeBranchCanvases(owner: string, entries: AlternativeBranchCanvasEntry[]) {
  alternativeBranchCanvasOwner = owner;
  alternativeBranchCanvases.value = entries.filter(entry => entry.directory && entry.canvasPath);
}
export function clearAlternativeBranchCanvases(owner: string) {
  if (alternativeBranchCanvasOwner !== owner) return;
  alternativeBranchCanvasOwner = "";
  alternativeBranchCanvases.value = [];
}
export function useAlternativeBranchCanvases() {
  return alternativeBranchCanvases;
}

/** ACT: 活跃会话的清单归属（仅来自只读控制视图，不拉清单）；画布菜单/分支重开据此按需取成员。 */
export type ActiveAlternativeContext = { directory: string; sessionFile?: string; manifestPath?: string };
const activeAlternativeContext = shallowRef<ActiveAlternativeContext>();
let activeAlternativeContextOwner = "";

/** 统一 owner 口径：分支画布列表与活跃会话归属都用它，切换时只清自己的登记。 */
export function alternativeBranchOwner(directory: string, sessionFile?: string) {
  return `${directory}\u0000${sessionFile ?? ""}`;
}

export function setActiveAlternativeContext(owner: string, context: ActiveAlternativeContext) {
  if (activeAlternativeContextOwner && activeAlternativeContextOwner !== owner) clearActiveAlternativeContext(activeAlternativeContextOwner);
  activeAlternativeContextOwner = owner;
  activeAlternativeContext.value = context;
}

export function clearActiveAlternativeContext(owner: string) {
  if (activeAlternativeContextOwner !== owner) return;
  activeAlternativeContextOwner = "";
  activeAlternativeContext.value = undefined;
  clearAlternativeBranchCanvases(owner);
}

export function useActiveAlternativeContext() {
  return activeAlternativeContext;
}

export function getActiveAlternativeContext(directory?: string) {
  const current = activeAlternativeContext.value;
  if (!current || !directory || current.directory !== directory) return undefined;
  return current;
}

/**
 * ACT: 按活跃工作区 + 会话 + 清单按需读取分支成员。
 * 只读取清单的 branch 入口信息，不加载逐分支进度、预览或选择；没有会话/清单归属时不猜。
 */
export async function fetchAlternativeBranchCanvases(context: ActiveAlternativeContext, signal?: AbortSignal): Promise<AlternativeBranchCanvasEntry[]> {
  const query = new URLSearchParams({ directory: context.directory });
  if (context.manifestPath) query.set("manifestPath", context.manifestPath);
  if (context.sessionFile) query.set("sessionFile", context.sessionFile);
  const { data } = await axios.get<{ data?: { manifestPath?: string; manifest?: { branches?: { id?: unknown; title?: unknown; canvasPath?: unknown }[] } } | null }>(
    `/api/agent/alternatives/get?${query}`,
    { headers: { "x-easyvideogen-workspace": "1" }, ...(signal ? { signal } : {}) },
  );
  const manifestPath = typeof data?.data?.manifestPath === "string" && data.data.manifestPath
    ? data.data.manifestPath
    : context.manifestPath;
  const branches = Array.isArray(data?.data?.manifest?.branches) ? data.data.manifest.branches : [];
  const entries: AlternativeBranchCanvasEntry[] = [];
  for (const branch of branches) {
    if (typeof branch?.id !== "string" || typeof branch.canvasPath !== "string" || !branch.canvasPath) continue;
    const entry: AlternativeBranchCanvasEntry = {
      directory: context.directory,
      branchId: branch.id,
      title: typeof branch.title === "string" && branch.title ? branch.title : branch.id,
      canvasPath: branch.canvasPath,
      ...(context.sessionFile ? { sessionFile: context.sessionFile } : {}),
      ...(manifestPath ? { manifestPath } : {}),
    };
    entries.push(entry);
  }
  return entries;
}

/** 按当前活跃会话刷新画布菜单的分支入口；旧归属的晚到回包不覆盖新登记，缺归属时返回 undefined。 */
export async function refreshActiveAlternativeBranchCanvases(directory: string, signal?: AbortSignal): Promise<AlternativeBranchCanvasEntry[] | undefined> {
  const context = getActiveAlternativeContext(directory);
  if (!context) return undefined;
  const entries = await fetchAlternativeBranchCanvases(context, signal);
  if (getActiveAlternativeContext(directory) !== context) return undefined;
  for (const entry of entries) {
    rememberAlternativeCanvasContext(directory, entry.canvasPath, {
      ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
      ...(entry.manifestPath ? { manifestPath: entry.manifestPath } : {}),
    });
  }
  setAlternativeBranchCanvases(alternativeBranchOwner(directory, context.sessionFile), entries);
  return entries;
}

/**
 * ACT: 分支画布的人工保存同样要携带打开分支时登记的会话/清单归属；桥身份写保持原桥接参数不变。
 * 无归属时 fail-closed，服务端会按 403 拒绝。
 */
function alternativeCanvasOwnershipParams(directory: string, path: string, authority?: WorkspaceWriteAuthority) {
  if (authority || !isAlternativeCanvasDocument(path)) return {};
  const context = alternativeCanvasContexts.get(`${cachePath(directory)}\u0000${cachePath(path)}`);
  if (!context) throw new Error("分支画布缺少会话/清单归属上下文，不能保存；请重新打开该备选分支");
  return {
    ...(context.sessionFile ? { sessionFile: context.sessionFile } : {}),
    ...(context.manifestPath ? { manifestPath: context.manifestPath } : {}),
  };
}

/** 分支画布领域读取：服务端按工作区+会话/清单成员精确校验，返回同一份字节的内容与 revision。 */
async function readAlternativeCanvasSnapshot(directory: string, path: string, context: AlternativeCanvasContext, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<TextSnapshot> {
  try {
    const { data } = await axios.get<{ data: TextSnapshot }>("/api/agent/alternatives/read", {
      params: {
        directory, path,
        ...(context.sessionFile ? { sessionFile: context.sessionFile } : {}),
        ...(context.manifestPath ? { manifestPath: context.manifestPath } : {}),
        ...(options?.maxBytes ? { maxBytes: options.maxBytes } : {}),
      },
      headers: { "x-easyvideogen-workspace": "1" },
      signal: options?.signal,
    });
    return data.data;
  } catch (error) {
    // ACT: 归属不匹配/清单缺失时把服务端原因带到界面，不能只显示 axios 的 “403”。
    if (axios.isAxiosError<{ message?: string }>(error)) throw new Error(error.response?.data?.message || error.message);
    throw error;
  }
}

function invalidateUrls(directory: string, path: string) {
  // ACT: 仅失效时保守合并路径写法；实际读取仍交服务端校验，区分大小写的文件最多多读一次。
  directory = cachePath(directory);
  path = cachePath(path);
  for (const [key, entry] of fileUrls) {
    const entryPath = cachePath(entry.path);
    if (cachePath(entry.directory) === directory && (entryPath === path || entryPath.startsWith(`${path}/`))) fileUrls.delete(key);
  }
}

/** 工作区资产路径必须是工作区相对路径；绝对路径、URL、盘符与 .. 在发起任何请求前拒绝。 */
export function normalizeWorkspaceAssetPath(path: string): string | undefined {
  if (typeof path !== "string" || !path.trim()) return undefined;
  const normalized = path.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized) || /^[a-z][a-z\d+.-]*:/i.test(normalized)) return undefined;
  const parts = normalized.split("/").filter(part => part && part !== ".");
  if (!parts.length || parts.some(part => part === "..")) return undefined;
  return parts.join("/");
}

export type WorkspaceAssetVersion = { path: string; exists: boolean; sha256?: string };
export type WorkspaceAssetPreview = { path: string; exists: boolean; sha256?: string };

export type WorkspaceAssetTransport = {
  readVersion(path: string): Promise<WorkspaceAssetVersion>;
  write(input: { path: string; content: string | Blob | ArrayBuffer; exclusive: boolean; expectedRevision?: string }): Promise<{ revision?: string }>;
};

export type WorkspaceAssetConflictReason = "externalPath" | "pathChanged" | "versionChanged" | "saveAsUnavailable";

export type WorkspaceAssetSaveResult =
  | { status: "saved"; path: string; writes: 1; exclusive: boolean; revision?: string }
  | { status: "savedAsNew"; path: string; writes: 1; revision?: string }
  | { status: "conflict"; writes: 0; reason: WorkspaceAssetConflictReason; current?: WorkspaceAssetVersion; saveAsAvailable: boolean }
  | { status: "linked"; path: string; writes: 0; version: WorkspaceAssetVersion };

export type WorkspaceAssetPreviewResult =
  | { ok: true; preview: WorkspaceAssetPreview }
  | { ok: false; code: "externalPath"; requests: 0 };

function sameAssetVersion(left: WorkspaceAssetPreview, right: WorkspaceAssetVersion) {
  if (left.exists !== right.exists) return false;
  if (!left.exists) return true;
  return typeof left.sha256 === "string" && left.sha256 !== "" && left.sha256 === right.sha256;
}

/** 预览（上传前的代理读取）：只按工作区相对路径读回目标版本，不写盘。 */
export async function previewWorkspaceAsset(transport: WorkspaceAssetTransport, path: string): Promise<WorkspaceAssetPreviewResult> {
  const normalized = normalizeWorkspaceAssetPath(path);
  if (!normalized) return { ok: false, code: "externalPath", requests: 0 };
  const version = await transport.readVersion(normalized);
  return { ok: true, preview: { path: normalized, exists: version.exists, ...(version.exists ? { sha256: version.sha256 } : {}) } };
}

async function saveAsNewAsset(input: { transport: WorkspaceAssetTransport; targetPath: string; saveAsPath: string | undefined; content: string | Blob | ArrayBuffer; current: WorkspaceAssetVersion }): Promise<WorkspaceAssetSaveResult> {
  if (!input.saveAsPath) return { status: "conflict", writes: 0, reason: "versionChanged", current: input.current, saveAsAvailable: true };
  const normalized = normalizeWorkspaceAssetPath(input.saveAsPath);
  if (!normalized || normalized === input.targetPath) return { status: "conflict", writes: 0, reason: "saveAsUnavailable", current: input.current, saveAsAvailable: true };
  const existing = await input.transport.readVersion(normalized);
  if (existing.exists) return { status: "conflict", writes: 0, reason: "versionChanged", current: existing, saveAsAvailable: true };
  const written = await input.transport.write({ path: normalized, content: input.content, exclusive: true });
  return { status: "savedAsNew", path: normalized, writes: 1, ...(written.revision ? { revision: written.revision } : {}) };
}

/**
 * 提交上传资产：以预览时版本为基线严格比较目标当前版本；同名不同散列、缺失、路径变更均 0 写。
 * 目标首次不存在时只做一次 exclusive 新建；冲突时可显式选择人工另存为新路径。
 */
export async function commitWorkspaceAsset(input: {
  transport: WorkspaceAssetTransport;
  targetPath: string;
  preview: WorkspaceAssetPreview;
  content: string | Blob | ArrayBuffer;
  saveAsPath?: string;
}): Promise<WorkspaceAssetSaveResult> {
  const targetPath = normalizeWorkspaceAssetPath(input.targetPath);
  if (!targetPath) return { status: "conflict", writes: 0, reason: "externalPath", saveAsAvailable: true };
  const previewPath = normalizeWorkspaceAssetPath(input.preview?.path ?? "");
  if (!previewPath || previewPath !== targetPath) return { status: "conflict", writes: 0, reason: "pathChanged", saveAsAvailable: true };
  const current = await input.transport.readVersion(targetPath);
  if (!sameAssetVersion(input.preview, current)) {
    return saveAsNewAsset({ transport: input.transport, targetPath, saveAsPath: input.saveAsPath, content: input.content, current });
  }
  if (input.preview.exists) {
    const written = await input.transport.write({ path: targetPath, content: input.content, exclusive: false, expectedRevision: input.preview.sha256 });
    return { status: "saved", path: targetPath, writes: 1, exclusive: false, ...(written.revision ? { revision: written.revision } : {}) };
  }
  // ACT: 预览时目标不存在：只以 exclusive 新建一次，避免与同时出现的同名文件互相覆盖。
  const written = await input.transport.write({ path: targetPath, content: input.content, exclusive: true });
  return { status: "saved", path: targetPath, writes: 1, exclusive: true, ...(written.revision ? { revision: written.revision } : {}) };
}

/** 重联/重新绑定资产：版本严格一致才返回 linked；不写目标，缺失或内容变更均冲突且 0 写。 */
export async function relinkWorkspaceAsset(input: {
  transport: WorkspaceAssetTransport;
  targetPath: string;
  preview: WorkspaceAssetPreview;
}): Promise<WorkspaceAssetSaveResult> {
  const targetPath = normalizeWorkspaceAssetPath(input.targetPath);
  if (!targetPath) return { status: "conflict", writes: 0, reason: "externalPath", saveAsAvailable: false };
  const previewPath = normalizeWorkspaceAssetPath(input.preview?.path ?? "");
  if (!previewPath || previewPath !== targetPath) return { status: "conflict", writes: 0, reason: "pathChanged", saveAsAvailable: false };
  const current = await input.transport.readVersion(targetPath);
  if (!sameAssetVersion(input.preview, current)) return { status: "conflict", writes: 0, reason: "versionChanged", current, saveAsAvailable: false };
  return { status: "linked", path: targetPath, writes: 0, version: current };
}

export default function useWorkspaceFiles(directory?: MaybeRefOrGetter<string | undefined>) {
  const workspace = directory === undefined ? useWorkspaceStore() : undefined;
  const revisions = new Map<string, string>();
  function getDirectory() {
    const path = directory === undefined ? workspace?.project?.directory : toValue(directory);
    if (!path) throw new Error("请先选择工作目录");
    return path;
  }

  function revisionKey(directory: string, path: string) {
    return `${directory}\u0000${path}`;
  }

  function invalidateRevisions(directory: string, path: string) {
    const prefix = `${directory}\u0000`;
    const normalizedPath = cachePath(path);
    for (const key of revisions.keys()) {
      if (!key.startsWith(prefix)) continue;
      const cachedPath = cachePath(key.slice(prefix.length));
      if (cachedPath === normalizedPath || cachedPath.startsWith(`${normalizedPath}/`)) revisions.delete(key);
    }
  }

  async function list(path = "", signal?: AbortSignal) {
    const { data } = await client.get<{ data: { directory: string; empty: boolean; entries: WorkspaceEntry[] } }>("/list", { params: { directory: getDirectory(), path }, signal });
    return data.data;
  }

  async function read(path: string) {
    const { data } = await client.get<ArrayBuffer>("/read", { params: { directory: getDirectory(), path }, responseType: "arraybuffer" });
    return data;
  }

  async function importImage(url: string) {
    const { data } = await client.post<{ data: { path: string; mimeType: string } }>("/importImage", { directory: getDirectory(), url });
    return data.data;
  }

  async function exportZip(signal?: AbortSignal) {
    const { data } = await client.get<Blob>("/export", { params: { directory: getDirectory() }, responseType: "blob", signal });
    return data;
  }

  function acquireUrl(path: string, mimeType?: string) {
    const directory = getDirectory();
    const key = JSON.stringify([directory, path, mimeType]);
    let entry = fileUrls.get(key);
    if (!entry) {
      const url = client.get<Blob>("/read", { params: { directory, path }, responseType: "blob" })
        .then(({ data }) => URL.createObjectURL(mimeType ? new Blob([data], { type: mimeType }) : data));
      entry = { directory, path, url, users: 0 };
      fileUrls.set(key, entry);
      const current = entry;
      void url.catch(() => { if (fileUrls.get(key) === current) fileUrls.delete(key); });
    }
    const current = entry;
    current.users++;
    let released = false;
    return {
      url: current.url,
      release() {
        if (released) return;
        released = true;
        if (--current.users) return;
        if (fileUrls.get(key) === current) fileUrls.delete(key);
        // 等待中的读取也要在最后一个使用者离开后释放，不撤销其他节点仍使用的 URL。
        void current.url.then(url => URL.revokeObjectURL(url), () => {});
      },
    };
  }

  async function readText(path: string, maxBytes?: number, signal?: AbortSignal) {
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) throw new Error("读取字节数必须为正整数");
    try {
      const { data } = await client.get<string>("/read", {
        params: { directory: getDirectory(), path }, responseType: "text", transformResponse: [], signal,
        headers: maxBytes === undefined ? undefined : { Range: `bytes=0-${maxBytes - 1}` },
      });
      return data;
    } catch (error) {
      if (maxBytes !== undefined && axios.isAxiosError(error) && error.response?.status === 416 && error.response.headers["content-range"] === "bytes */0") return "";
      throw error;
    }
  }

  async function readJson<T = unknown>(path: string, signal?: AbortSignal): Promise<T> {
    const text = await readText(path, undefined, signal);
    signal?.throwIfAborted();
    return JSON.parse(text);
  }

  async function readTextSnapshot(path: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<TextSnapshot> {
    if (options?.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)) throw new Error("读取字节数必须为正整数");
    const directory = getDirectory();
    // ACT: 分支画布 `.agent/alternatives/**/canvas.json` 不走公开文件读取；只有打开分支时登记的
    // 会话/清单归属才能通过服务端领域读取，禁止用路径猜测归属。
    if (isAlternativeCanvasDocument(path)) {
      const context = alternativeCanvasContexts.get(`${cachePath(directory)}\u0000${cachePath(path)}`);
      if (!context) throw new Error("分支画布缺少会话/清单归属上下文，不能按路径读取；请重新打开该备选分支");
      const snapshot = await readAlternativeCanvasSnapshot(directory, path, context, { signal: options?.signal, ...(options?.maxBytes ? { maxBytes: options.maxBytes } : {}) });
      revisions.set(revisionKey(directory, path), snapshot.revision);
      return snapshot;
    }
    const { data } = await client.get<{ data: TextSnapshot }>("/read", {
      params: { directory, path, snapshot: true, maxBytes: options?.maxBytes }, signal: options?.signal,
    });
    return data.data;
  }

  async function writeTextSnapshot(path: string, text: string, snapshot: Pick<TextSnapshot, "revision" | "encoding">, authority?: WorkspaceWriteAuthority) {
    const directory = getDirectory();
    const { data } = await client.put<{ data: { revision: string } }>("/write", text, {
      params: { directory, path, expectedRevision: snapshot.revision || undefined, exclusive: snapshot.revision ? undefined : "true", encoding: snapshot.encoding, ...alternativeCanvasOwnershipParams(directory, path, authority), ...authorityParams(authority) },
      headers: { "Content-Type": "application/octet-stream" },
    });
    revisions.set(revisionKey(directory, path), data.data.revision);
    invalidateUrls(directory, path);
    return data.data.revision;
  }

  async function hash(paths: string[], signal?: AbortSignal) {
    const directory = getDirectory();
    const entries: [string, string][] = [];
    // ACT: 逐个读取，避免多个 100 MB 参考资产同时进入内存。
    for (const path of paths) {
      const { data } = await client.get<{ data: { sha256: string } }>("/read", {
        params: { directory, path, hash: true }, signal,
      });
      entries.push([path, data.data.sha256]);
    }
    return Object.fromEntries(entries);
  }

  async function write(path: string, content: string | Blob | ArrayBuffer, exclusive = false, signal?: AbortSignal, authority?: WorkspaceWriteAuthority) {
    const directory = getDirectory();
    const key = revisionKey(directory, path);
    let expectedRevision = exclusive ? undefined : revisions.get(key);
    let createExclusive = exclusive;
    if (!exclusive && !expectedRevision) {
      // ACT: 首次覆盖多一次哈希请求取得 CAS 基线；之后复用成功写入返回的 revision，避免每次现取最新版本而失去并发保护。
      // 不复用 hash()：它内部重新读取当前目录，而本方法跨 await，必须沿用操作开始时的目录快照。
      try {
        const { data: hashed } = await client.get<{ data: { sha256: string } }>("/read", { params: { directory, path, hash: true }, signal });
        expectedRevision = hashed.data.sha256;
      }
      catch (error) {
        if (!axios.isAxiosError(error) || error.response?.status !== 404) throw error;
        createExclusive = true;
      }
    }
    const { data } = await client.put<{ data: { revision: string } }>("/write", content, {
      params: { directory, path, exclusive: createExclusive, expectedRevision, ...alternativeCanvasOwnershipParams(directory, path, authority), ...authorityParams(authority) }, signal,
      headers: { "Content-Type": "application/octet-stream" },
    });
    revisions.set(key, data.data.revision);
    invalidateUrls(directory, path);
  }

  function writeJson(path: string, data: unknown, exclusive = false, authority?: WorkspaceWriteAuthority) {
    // ACT: Agent 新建画布同样要带桥接身份，服务端据此校验冻结目标/来源目录，不能退回无身份普通写入。
    return write(path, `${JSON.stringify(data, null, 2)}\n`, exclusive, undefined, authority);
  }

  async function writeJsonSnapshot(path: string, data: unknown, expectedRevision: string, authority?: WorkspaceWriteAuthority) {
    const content = `${JSON.stringify(data, null, 2)}\n`;
    const directory = getDirectory();
    // ACT: 有 expectedRevision 走 CAS 覆盖，空 expectedRevision 只能排他新建。
    // 不再自动读取“最新磁盘哈希”后覆盖；已存在画布缺 revision 时由加载/绑定层补真实快照，写入层直接报冲突。
    const { data: response } = await client.put<{ data: { revision: string } }>("/write", content, {
      params: { directory, path, expectedRevision: expectedRevision || undefined, exclusive: expectedRevision ? undefined : "true", ...alternativeCanvasOwnershipParams(directory, path, authority), ...authorityParams(authority) }, headers: { "Content-Type": "application/octet-stream" },
    });
    revisions.set(revisionKey(directory, path), response.data.revision);
    invalidateUrls(directory, path);
    return response.data.revision;
  }

  async function renameSnapshot(path: string, target: string, authority?: WorkspaceWriteAuthority) {
    const directory = getDirectory();
    // ACT: Agent 发起的改名带上桥接操作身份与执行代次，服务端在同一文件锁内复核后才落盘。
    const { data } = await client.post<{ data: { revised?: string } | null }>("/rename", {
      directory, path, target,
      ...(authority ? { opId: authority.opId, executorGeneration: authority.executorGeneration, ...(authority.sessionFile ? { sessionFile: authority.sessionFile } : {}) } : {}),
    });
    invalidateRevisions(directory, path);
    invalidateRevisions(directory, target);
    invalidateUrls(directory, path);
    invalidateUrls(directory, target);
    // ACT: 服务端按改名后目标文件真实字节返回 revised，供桥接回执登记本次写 revision。
    return data.data?.revised;
  }

  async function rename(path: string, target: string, authority?: WorkspaceWriteAuthority) {
    await renameSnapshot(path, target, authority);
  }

  async function copy(path: string, target: string) {
    const directory = getDirectory();
    await client.post("/copy", { directory, path, target });
    invalidateRevisions(directory, target);
    invalidateUrls(directory, target);
  }

  async function reveal(path: string) {
    await client.post("/reveal", { directory: getDirectory(), path });
  }

  async function remove(path: string, recursive = false) {
    const directory = getDirectory();
    await client.delete("/remove", { data: { directory, path, recursive } });
    invalidateRevisions(directory, path);
    invalidateUrls(directory, path);
  }

  async function directoryExists(path: string) {
    const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
    const index = normalized.lastIndexOf("/");
    const { entries } = await list(index < 0 ? "" : normalized.slice(0, index));
    return entries.some(entry => entry.name === normalized.slice(index + 1) && entry.type === "directory");
  }

  function mkdir(path: string) {
    const directory = getDirectory();
    const key = JSON.stringify([directory, path]);
    const pending = mkdirRequests.get(key);
    if (pending) return pending;
    // ACT: 并发建目录时服务端可能返回 EEXIST/EBUSY；先确认目录已存在则跳过请求，同一目标并发时复用同一请求。
    const request: Promise<void> = (async () => {
      if (await directoryExists(path)) return;
      await client.post("/mkdir", { directory, path }).catch(error => {
        if (!axios.isAxiosError(error) || error.response?.status !== 409) throw error;
      });
    })().finally(() => mkdirRequests.delete(key));
    mkdirRequests.set(key, request);
    return request;
  }

  function mediaUrl(path: string) {
    return `${client.defaults.baseURL}/read?${new URLSearchParams({ directory: getDirectory(), path })}`;
  }

  async function download(path: string, fileName?: string): Promise<boolean> {
    if (!actualPlatform.isDesktop) return false;
    const directory = getDirectory();
    const name = fileName || path.split(/[\\/]/).pop() || "download";
    const { data: selectData } = await axios.post<{ code: number; data: { token: string | null }; message?: string }>(
      "/api/desktop/selectSaveFile", { fileName: name }, { headers: { "x-easyvideogen-desktop": "1" } });
    if (selectData.code !== 200) throw new Error(selectData.message || "选择保存位置失败");
    const token = selectData.data?.token;
    if (!token) return false;
    const { data } = await axios.post<{ code: number; data: { saved: boolean }; message?: string }>(
      "/api/desktop/saveWorkspaceFile", { token, directory, path },
      { headers: { "x-easyvideogen-desktop": "1", "x-easyvideogen-workspace": "1" } });
    if (data.code !== 200 || typeof data.data?.saved !== "boolean") throw new Error(data.message || "保存文件失败");
    // ACT: 取消另存返回 false 时不提示；真正写入成功才给“已保存”反馈。
    if (data.data.saved) ElMessage.success(`已保存：${name}`);
    return data.data.saved;
  }

  /** 工作区资产上传/代理/重联共用传输：路径校验在调用前完成，外部路径不会发起请求。 */
  function assetTransport(directory: string, signal?: AbortSignal): WorkspaceAssetTransport {
    return {
      async readVersion(path) {
        try {
          const { data } = await client.get<{ data: { sha256: string } }>("/read", { params: { directory, path, hash: true }, signal });
          return { path, exists: true, sha256: data.data.sha256 };
        } catch (error) {
          if (axios.isAxiosError(error) && error.response?.status === 404) return { path, exists: false };
          throw error;
        }
      },
      async write({ path, content, exclusive, expectedRevision }) {
        const { data } = await client.put<{ data: { revision: string } }>("/write", content, {
          params: { directory, path, exclusive, ...(expectedRevision ? { expectedRevision } : {}) },
          signal,
          headers: { "Content-Type": "application/octet-stream" },
        });
        revisions.set(revisionKey(directory, path), data.data.revision);
        invalidateUrls(directory, path);
        return { revision: data.data.revision };
      },
    };
  }

  async function previewAsset(path: string, signal?: AbortSignal) {
    return previewWorkspaceAsset(assetTransport(getDirectory(), signal), path);
  }

  async function commitAsset(input: { targetPath: string; preview: WorkspaceAssetPreview; content: string | Blob | ArrayBuffer; saveAsPath?: string }, signal?: AbortSignal) {
    return commitWorkspaceAsset({ transport: assetTransport(getDirectory(), signal), ...input });
  }

  async function relinkAsset(input: { targetPath: string; preview: WorkspaceAssetPreview }, signal?: AbortSignal) {
    return relinkWorkspaceAsset({ transport: assetTransport(getDirectory(), signal), ...input });
  }

  // ACT: 当前目录逐次读取；跨 await 或防抖的操作传入目录字符串，固定本次目标。
  return { list, read, importImage, exportZip, acquireUrl, readText, readJson, readTextSnapshot, hash, writeTextSnapshot, write, writeJson, writeJsonSnapshot, rename, renameSnapshot, copy, reveal, remove, mkdir, mediaUrl, download, previewAsset, commitAsset, relinkAsset };
}
