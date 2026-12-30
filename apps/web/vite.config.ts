import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";
import desktopConfig from "../../electrobun.config.ts";
import postcssConfig from "../../postcss.config.ts";
import { i18nPlugin } from "@easyvideogen/i18n/vite";

const serverOrigin = `http://127.0.0.1:${process.env.EASYVIDEOGEN_SERVER_PORT || 3000}`;

export default defineConfig({
  css: { postcss: postcssConfig },
  define: {
    "import.meta.env.appVersion": JSON.stringify(desktopConfig.app.version),
  },
  server: {
    proxy: {
      "/mcp": { target: serverOrigin, changeOrigin: false },
      "/a2a": { target: serverOrigin, changeOrigin: false },
      "/api": {
        target: serverOrigin,
        changeOrigin: false,
        configure(proxy) {
          proxy.on("proxyReq", (request, incoming) => {
            request.setHeader("x-easyvideogen-local-client", ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(incoming.socket.remoteAddress ?? "") ? "1" : "0");
          });
        },
      },
    },
  },
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      { find: /^shiki$/, replacement: fileURLToPath(new URL("./src/lib/shiki.ts", import.meta.url)) },
    ],
  },
  optimizeDeps: {
    // ACT: 依赖扫描不执行 unplugin-vue-components 的模板改写，Element Plus 按需组件与样式
    // 只在懒加载面板首次打开时才被发现，触发 "optimized dependencies changed. reloading" 整页刷新。
    // entries 把启动扫描扩到全部源码（覆盖 shiki 这类运行时才加载的依赖）；
    // include 预置扫描发现不了的 Element Plus 按需样式，条目来自运行时积累的完整依赖清单。
    // ACT: 上限：以后新用到列表之外的 Element Plus 组件时，首次打开仍会整页刷新一次，届时把对应条目补进 include。
    entries: ["index.html", "src/**/*.{vue,ts}"],
    include: [
      "element-plus/es",
      "element-plus/es/components/alert/style/css",
      "element-plus/es/components/badge/style/css",
      "element-plus/es/components/base/style/css",
      "element-plus/es/components/button-group/style/css",
      "element-plus/es/components/button/style/css",
      "element-plus/es/components/card/style/css",
      "element-plus/es/components/checkbox-group/style/css",
      "element-plus/es/components/checkbox/style/css",
      "element-plus/es/components/col/style/css",
      "element-plus/es/components/collapse-item/style/css",
      "element-plus/es/components/collapse/style/css",
      "element-plus/es/components/color-picker/style/css",
      "element-plus/es/components/config-provider/style/css",
      "element-plus/es/components/container/style/css",
      "element-plus/es/components/dialog/style/css",
      "element-plus/es/components/divider/style/css",
      "element-plus/es/components/drawer/style/css",
      "element-plus/es/components/dropdown-item/style/css",
      "element-plus/es/components/dropdown-menu/style/css",
      "element-plus/es/components/dropdown/style/css",
      "element-plus/es/components/empty/style/css",
      "element-plus/es/components/footer/style/css",
      "element-plus/es/components/form-item/style/css",
      "element-plus/es/components/form/style/css",
      "element-plus/es/components/header/style/css",
      "element-plus/es/components/icon/style/css",
      "element-plus/es/components/image-viewer/style/css",
      "element-plus/es/components/image/style/css",
      "element-plus/es/components/input-number/style/css",
      "element-plus/es/components/input/style/css",
      "element-plus/es/components/link/style/css",
      "element-plus/es/components/loading/style/css",
      "element-plus/es/components/main/style/css",
      "element-plus/es/components/message-box/style/css",
      "element-plus/es/components/message/style/css",
      "element-plus/es/components/option-group/style/css",
      "element-plus/es/components/option/style/css",
      "element-plus/es/components/popconfirm/style/css",
      "element-plus/es/components/popover/style/css",
      "element-plus/es/components/progress/style/css",
      "element-plus/es/components/radio-button/style/css",
      "element-plus/es/components/radio-group/style/css",
      "element-plus/es/components/radio/style/css",
      "element-plus/es/components/result/style/css",
      "element-plus/es/components/row/style/css",
      "element-plus/es/components/scrollbar/style/css",
      "element-plus/es/components/segmented/style/css",
      "element-plus/es/components/select/style/css",
      "element-plus/es/components/slider/style/css",
      "element-plus/es/components/space/style/css",
      "element-plus/es/components/switch/style/css",
      "element-plus/es/components/tab-pane/style/css",
      "element-plus/es/components/table-column/style/css",
      "element-plus/es/components/table-v2/style/css",
      "element-plus/es/components/table/style/css",
      "element-plus/es/components/tabs/style/css",
      "element-plus/es/components/tag/style/css",
      "element-plus/es/components/text/style/css",
      "element-plus/es/components/tooltip/style/css",
      "element-plus/es/components/tree/style/css",
    ],
  },
  build: {
    outDir: "../../build/web",
    emptyOutDir: true,
  },
  plugins: [
    i18nPlugin(),
    vue(),
    components({
      globsExclude: ["src/components/settings/panels/**/*Dialog.vue"],
      dts: "src/types/components.d.ts",
      resolvers: [
        ElementPlusResolver(),
        (name) => {
          if (name.startsWith("Icon")) return { name, from: "@tabler/icons-vue" };
        },
      ],
    }),
  ],
});
