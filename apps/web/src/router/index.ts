import { createRouter, createWebHashHistory } from "vue-router";
import axios from "axios";
import { ElMessage } from "element-plus";
import { useHelloStore } from "@/stores/hello";
import { useWorkspaceStore } from "@/stores/workspace";
// ACT: 首页在空闲时预热这个模块，避免 dev 下首次进工作区现编译，点击后数秒空白像死机。
export const preloadWorkspace = () => import("@/pages/workspace/index.vue");
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: "/",
      redirect: "/hello",
    },
    {
      path: "/hello",
      beforeEnter: async () => await useHelloStore().load() ? { path: "/home", replace: true } : true,
      component: () => import("@/pages/hello/index.vue"),
    },
    {
      path: "/home",
      component: () => import("@/pages/home/index.vue"),
    },
    {
      path: "/canvas",
      redirect: "/workspace",
    },
    {
      path: "/workspace",
      beforeEnter: async () => {
        const workspaceStore = useWorkspaceStore();
        const project = workspaceStore.project;
        if (!project) return { path: "/home", replace: true };
        // ACT: 首页刚刚校验过的目录不再重复 /check；冷启动、跨窗口进入仍走下面的校验。
        if (workspaceStore.consumeVerified(project.directory)) return true;
        try {
          await axios.get("/api/workspaces/check", {
            params: { directory: project.directory }, headers: { "x-easyvideogen-workspace": "1" },
          });
        } catch (error) {
          if (axios.isAxiosError(error) && error.response?.status === 404) {
            workspaceStore.closeProject();
            ElMessage.warning("项目文件夹不存在，请重新选择");
            return { path: "/home", replace: true };
          }
        }
        return true;
      },
      component: preloadWorkspace,
    },
  ],
});
export default router;
