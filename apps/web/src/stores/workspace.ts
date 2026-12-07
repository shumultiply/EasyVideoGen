import { defineStore } from "pinia";
import { ref } from "vue";
import axios from "axios";
import type { AgentAttachment } from "@/components/agent/types";

export type Project = {
  directory: string;
  name: string;
  lastOpenedAt: number;
};

export const useWorkspaceStore = defineStore("workspace", () => {
  const project = ref<Project | null>(null);
  const projectList = ref<Project[]>([]);
  const projectLoading = ref(false);
  const projectLoadingDrawn = ref(false);
  const projectLoadingVisible = ref(false);
  const pendingCanvasMode = ref<"" | "new">("");
  const lastCanvasByProject = ref<Record<string, string>>({});
  // 首页校验通过的目录只用于跳过下一次路由守卫的重复 /check，不持久化。
  const verifiedDirectory = ref("");
  const pendingAgentMessage = ref<{ directory: string; prompt: string; attachments?: AgentAttachment[]; model: string; reasoningEffort: string; unattended: boolean } | null>(null);

  function consumeVerified(directory: string) {
    if (verifiedDirectory.value !== directory) return false;
    verifiedDirectory.value = "";
    return true;
  }

  function rememberCanvas(directory: string, canvasId: string) {
    lastCanvasByProject.value = { ...lastCanvasByProject.value, [directory]: canvasId };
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
    const added = { directory: checkedDirectory, name: name?.trim() || existing?.name || checkedDirectory.split(/[\\/]/).filter(Boolean).at(-1) || checkedDirectory, lastOpenedAt: Date.now() };
    projectList.value = [
      added,
      ...projectList.value.filter(item => item.directory !== previousDirectory && item.directory !== checkedDirectory),
    ];
    return added;
  }

  async function openProject(path: string, previousDirectory = path, signal?: AbortSignal) {
    project.value = await addProject(path, undefined, signal, previousDirectory);
    pendingAgentMessage.value = null;
  }

  function renameProject(path: string, name: string) {
    const target = projectList.value.find(item => item.directory === path);
    if (!target || !name.trim()) return;
    target.name = name.trim();
    if (project.value?.directory === path) project.value = target;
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

  return { project, projectList, projectLoading, projectLoadingDrawn, projectLoadingVisible, pendingCanvasMode, lastCanvasByProject, verifiedDirectory, consumeVerified, rememberCanvas, pendingAgentMessage, addProject, openProject, renameProject, removeProject, closeProject };
}, {
  persist: {
    key: "easyvideogen.projectList",
    pick: ["project", "projectList", "lastCanvasByProject"],
  },
});
