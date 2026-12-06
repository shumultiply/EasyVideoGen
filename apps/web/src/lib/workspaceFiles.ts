import axios from "axios";
import { isDesktop } from "./platform";
import { toValue, type MaybeRefOrGetter } from "vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { registerApiLanguage } from "@/lib/i18n";

type WorkspaceEntry = { name: string; path: string; type: "file" | "directory" };
export type TextSnapshot = { text: string; revision: string; encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" };
const client = axios.create({ baseURL: "/api/workspaces/files", headers: { "x-easyvideogen-workspace": "1" } });
registerApiLanguage(client);
const fileUrls = new Map<string, { directory: string; path: string; url: Promise<string>; users: number }>();
const mkdirRequests = new Map<string, Promise<void>>();

function cachePath(path: string) {
  return path.replaceAll("\\", "/").split("/").filter(part => part && part !== ".").join("/").toLowerCase();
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
    const { data } = await client.get<{ data: TextSnapshot }>("/read", {
      params: { directory: getDirectory(), path, snapshot: true, maxBytes: options?.maxBytes }, signal: options?.signal,
    });
    return data.data;
  }

  async function writeTextSnapshot(path: string, text: string, snapshot: Pick<TextSnapshot, "revision" | "encoding">) {
    const directory = getDirectory();
    const { data } = await client.put<{ data: { revision: string } }>("/write", text, {
      params: { directory, path, expectedRevision: snapshot.revision || undefined, exclusive: snapshot.revision ? undefined : "true", encoding: snapshot.encoding },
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

  async function write(path: string, content: string | Blob | ArrayBuffer, exclusive = false, signal?: AbortSignal) {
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
      params: { directory, path, exclusive: createExclusive, expectedRevision }, signal,
      headers: { "Content-Type": "application/octet-stream" },
    });
    revisions.set(key, data.data.revision);
    invalidateUrls(directory, path);
  }

  function writeJson(path: string, data: unknown, exclusive = false) {
    return write(path, `${JSON.stringify(data, null, 2)}\n`, exclusive);
  }

  async function writeJsonSnapshot(path: string, data: unknown, expectedRevision: string) {
    const content = `${JSON.stringify(data, null, 2)}\n`;
    const directory = getDirectory();
    // ACT: 有 expectedRevision 走 CAS 覆盖，空 expectedRevision 只能排他新建。
    // 不再自动读取“最新磁盘哈希”后覆盖；已存在画布缺 revision 时由加载/绑定层补真实快照，写入层直接报冲突。
    const { data: response } = await client.put<{ data: { revision: string } }>("/write", content, {
      params: { directory, path, expectedRevision: expectedRevision || undefined, exclusive: expectedRevision ? undefined : "true" }, headers: { "Content-Type": "application/octet-stream" },
    });
    revisions.set(revisionKey(directory, path), response.data.revision);
    invalidateUrls(directory, path);
    return response.data.revision;
  }

  async function rename(path: string, target: string) {
    const directory = getDirectory();
    await client.post("/rename", { directory, path, target });
    invalidateRevisions(directory, path);
    invalidateRevisions(directory, target);
    invalidateUrls(directory, path);
    invalidateUrls(directory, target);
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
    if (!isDesktop) return false;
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
    return data.data.saved;
  }

  // ACT: 当前目录逐次读取；跨 await 或防抖的操作传入目录字符串，固定本次目标。
  return { list, read, importImage, exportZip, acquireUrl, readText, readJson, readTextSnapshot, hash, writeTextSnapshot, write, writeJson, writeJsonSnapshot, rename, copy, reveal, remove, mkdir, mediaUrl, download };
}
