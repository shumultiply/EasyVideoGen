import axios from "axios";
import { ElMessage } from "element-plus";
import { actualPlatform } from "./platform";

/** 节点下载按钮据此展示保存中/已保存；保留布尔值兼容旧监听方。 */
export type DownloadStateDetail = boolean | { saving: boolean; saved?: boolean; started?: boolean };

const internalDownloadAttribute = "data-easyvideogen-internal-download";

function downloadStateEvent(detail: DownloadStateDetail) {
  return new CustomEvent<DownloadStateDetail>("downloadstate", { detail });
}

export default async function saveFile(content: Blob | (() => Promise<Blob>), fileName: string): Promise<boolean> {
  if (actualPlatform.isDesktop) {
    const { data: selectData } = await axios.post<{ code: number; data: { token: string | null }; message?: string }>(
      "/api/desktop/selectSaveFile",
      { fileName },
      { headers: { "x-easyvideogen-desktop": "1" } },
    );
    if (selectData.code !== 200) throw new Error(selectData.message || "选择保存位置失败");
    const token = selectData.data?.token;
    // ACT: 用户取消另存窗口时不提示成功；只有真正写盘成功才给“已保存”反馈。
    if (!token) return false;
    const blob = typeof content === "function" ? await content() : content;
    const { data } = await axios.post<{ code: number; data: { saved: boolean }; message?: string }>("/api/desktop/saveFile", blob, {
      params: { token },
      headers: { "Content-Type": "application/octet-stream", "x-easyvideogen-desktop": "1" },
    });
    if (data.code !== 200 || typeof data.data?.saved !== "boolean") throw new Error(data.message || "保存文件失败");
    if (data.data.saved) ElMessage.success(`已保存：${fileName}`);
    return data.data.saved;
  }
  const blob = typeof content === "function" ? await content() : content;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.setAttribute(internalDownloadAttribute, "true");
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  // ACT: 浏览器下载是否落盘不可知，只在触发下载后提示已开始。
  ElMessage.success(`已开始下载：${fileName}`);
  return true;
}

export function registerDownloads() {
  const pending = new WeakSet<HTMLAnchorElement>();
  function handleDownload(event: MouseEvent) {
    const link = event.composedPath().find(element => element instanceof HTMLAnchorElement && element.hasAttribute("download")) as HTMLAnchorElement | undefined;
    // ACT: saveFile 自己触发的临时下载链接不能再被拦截，否则会递归保存并重复提示。
    if (!link?.href || event.button !== 0 || link.hasAttribute(internalDownloadAttribute)) return;
    const url = new URL(link.href);
    if (url.origin !== window.location.origin || !["blob:", "http:", "https:"].includes(url.protocol)) return;
    if (pending.has(link) || link.getAttribute("aria-disabled") === "true") {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    pending.add(link);
    link.dispatchEvent(downloadStateEvent({ saving: true }));
    // ACT: 捕获同源下载以兼容已安装节点；工作区直链在桌面端改走服务端内核拷贝，其余用 fetch 复用底层存储，不再经 XHR 二次读入内存。
    // ACT: 网页端一并接管同源下载，保存成功由 saveFile/工作区下载统一提示一次，节点按钮只更新保存态。
    let saved = false;
    const download = actualPlatform.isDesktop && url.pathname === "/api/workspaces/files/read"
      ? import("./workspaceFiles").then(({ default: useWorkspaceFiles }) => {
        const directory = url.searchParams.get("directory");
        const path = url.searchParams.get("path");
        if (!directory || !path) throw new Error("下载地址缺少工作区参数");
        return useWorkspaceFiles(directory).download(path, link.download || undefined);
      })
      : saveFile(() => fetch(url.href, { headers: { "x-easyvideogen-workspace": "1" } }).then(response => {
        if (!response.ok) throw new Error(`下载失败（${response.status}）`);
        return response.blob();
      }), link.download || "download");
    void download.then(result => {
      saved = result === true;
    }).catch(error => {
      saved = false;
      ElMessage.warning(axios.isAxiosError<{ message?: string }>(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : "保存文件失败");
    }).finally(() => {
      pending.delete(link);
      // ACT: 只有桌面真正写盘成功才算“已保存”；网页只是触发浏览器下载，必须显示“已开始下载”。
      const persisted = actualPlatform.isDesktop && saved;
      link.dispatchEvent(downloadStateEvent({ saving: false, saved: persisted, ...(!persisted && saved ? { started: true } : {}) }));
    });
  }
  document.addEventListener("click", handleDownload, true);
  return () => document.removeEventListener("click", handleDownload, true);
}
