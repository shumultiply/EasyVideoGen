import { defineStore } from "pinia";
import { ref } from "vue";
import axios from "axios";
import type { AgentAttachment } from "@/components/agent/types";
import { normalizeVideoSettings, type VideoSettings } from "@easyvideogen/node-shared/videoSettings";

export type Project = {
  directory: string;
  name: string;
  lastOpenedAt: number;
  videoSettings?: VideoSettings;
};

export type PendingCanvasMode = "" | "new" | "defer";

/** 首页带着提示词/附件发送时延迟建画布，交给 Agent 首个 addCanvas 创建命名画布；空发送仍自动建默认画布。 */
export function pendingCanvasModeForSend(shouldSend: boolean): PendingCanvasMode {
  return shouldSend ? "defer" : "";
}

/** 首进工作区时的画布准备方式：defer 不建画布，new 新建空白画布，空串在确实没有画布时自动建默认画布。 */
export function planPendingCanvas(mode: PendingCanvasMode, hasCanvases: boolean) {
  return {
    createNewCanvas: mode === "new",
    createDefaultCanvas: mode === "" && !hasCanvases,
  };
}

/** 首页一次提交的事务：创建画布/会话后才写回对应字段，重试沿用已经完成的阶段。 */
export type PendingAgentMessage = {
  directory: string;
  prompt: string;
  attachments?: AgentAttachment[];
  model: string;
  reasoningEffort: string;
  unattended: boolean;
  videoSettings?: VideoSettings;
  /** 本次提交创建的画布；空表示还没创建成功。 */
  canvasId?: string;
  /** 本次提交创建的会话（已持久化画布绑定）；空表示还没创建成功。 */
  sessionFile?: string;
  /** 本次提交固定的 runId，重试发送沿用同一个；服务端据此确认是否已经受理。 */
  runId?: string;
  /** 首页提交的持久幂等标识；服务端持久受理回执按它查询。 */
  submissionId?: string;
  awaitingReceipt?: boolean;
};

export const useWorkspaceStore = defineStore("workspace", () => {
  const project = ref<Project | null>(null);
  const projectList = ref<Project[]>([]);
  const projectLoading = ref(false);
  const projectLoadingDrawn = ref(false);
  const projectLoadingVisible = ref(false);
  const pendingCanvasMode = ref<PendingCanvasMode>("");
  const lastCanvasByProject = ref<Record<string, string>>({});
  // 首页校验通过的目录只用于跳过下一次路由守卫的重复 /check，不持久化。
  const verifiedDirectory = ref("");
  const pendingAgentMessage = ref<PendingAgentMessage | null>(null);
  // ACT: 首页提交事务的全局驱动者；多个 conversation 实例共用同一条消息，只能有一个在推进。
  const pendingHomeDriver = ref<string | null>(null);
  // ACT: 唤醒 watcher 按最新状态重跑事务（不依赖 pendingAgentMessage 对象引用变化）。
  const pendingHomeWake = ref(0);
  // ACT: 首页提交事务仍在推进时保持遮罩，避免先露出旧画布再切到新画布。
  const pendingHomeBlocking = ref(false);

  function consumeVerified(directory: string) {
    if (verifiedDirectory.value !== directory) return false;
    verifiedDirectory.value = "";
    return true;
  }

  function rememberCanvas(directory: string, canvasId: string) {
    lastCanvasByProject.value = { ...lastCanvasByProject.value, [directory]: canvasId };
  }

  function consumePendingCanvasMode(): PendingCanvasMode {
    const mode = pendingCanvasMode.value;
    pendingCanvasMode.value = "";
    return mode;
  }

  async function addProject(path: string, name?: string, signal?: AbortSignal, previousDirectory = path) {
    const { data } = await axios.get<{ code: number; data?: { directory: string }; message?: string }>("/api/workspaces/check", {
      params: { directory: path }, headers: { "x-easyvideogen-workspace": "1" }, signal,
    });
    signal?.throwIfAborted();
    if (data.code !== 200 || !data.data?.directory) throw new Error(data.message || "工作目录校验失败");
    const checkedDirectory = data.data.directory;
    verifiedDirectory.value = checkedDirectory;
    const existing = projectList.value.find(project => project.directory === previousDirectory)
      ?? projectList.value.find(project => project.directory === checkedDirectory);
    const added = { directory: checkedDirectory, name: name?.trim() || existing?.name || checkedDirectory.split(/[\\/]/).filter(Boolean).at(-1) || checkedDirectory, lastOpenedAt: Date.now(), ...(existing?.videoSettings ? { videoSettings: normalizeVideoSettings(existing.videoSettings) } : {}) };
    projectList.value = [
      added,
      ...projectList.value.filter(item => item.directory !== previousDirectory && item.directory !== checkedDirectory),
    ];
    return added;
  }

  async function openProject(path: string, previousDirectory = path, signal?: AbortSignal) {
    // 直接打开已有项目不应沿用上一次发送残留的画布准备模式；发送流程会在 openProject 之后重新设置。
    pendingCanvasMode.value = "";
    project.value = await addProject(path, undefined, signal, previousDirectory);
    pendingAgentMessage.value = null;
    pendingHomeDriver.value = null;
    pendingHomeBlocking.value = false;
  }

  function renameProject(path: string, name: string) {
    const target = projectList.value.find(item => item.directory === path);
    if (!target || !name.trim()) return;
    target.name = name.trim();
    if (project.value?.directory === path) project.value = target;
  }

  function setVideoSettings(path: string, value: VideoSettings) {
    const target = projectList.value.find(item => item.directory === path);
    if (target) target.videoSettings = normalizeVideoSettings(value);
    if (project.value?.directory === path) project.value = { ...project.value, videoSettings: normalizeVideoSettings(value) };
  }

  function removeProject(path: string) {
    projectList.value = projectList.value.filter(item => item.directory !== path);
    if (project.value?.directory === path) project.value = null;
    const { [path]: _removed, ...rest } = lastCanvasByProject.value;
    lastCanvasByProject.value = rest;
    if (verifiedDirectory.value === path) verifiedDirectory.value = "";
    pendingCanvasMode.value = "";
  }

  function closeProject() {
    project.value = null;
    verifiedDirectory.value = "";
    pendingCanvasMode.value = "";
  }

  return { project, projectList, projectLoading, projectLoadingDrawn, projectLoadingVisible, pendingCanvasMode, consumePendingCanvasMode, lastCanvasByProject, verifiedDirectory, consumeVerified, rememberCanvas, setVideoSettings, pendingAgentMessage, pendingHomeDriver, pendingHomeWake, pendingHomeBlocking, addProject, openProject, renameProject, removeProject, closeProject };
}, {
  persist: {
    key: "easyvideogen.projectList",
    pick: ["project", "projectList", "lastCanvasByProject"],
  },
});
