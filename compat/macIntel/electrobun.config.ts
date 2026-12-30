import type { ElectrobunConfig } from "electrobun";
import { packageManager } from "../../package.json";
import shared from "./generated/config.json";

export default {
  app: shared.app,
  build: {
    // ACT: Electrobun 1.18.1 默认内置的 Bun 1.3.13 会卡住 undici 响应体，打包运行时与仓库固定的 Bun 版本一致。
    bunVersion: packageManager.slice("bun@".length),
    // ACT: 与主桌面构建一致，保留 Photon、anydoc 与沙盒的 WASM/Worker 运行时目录。
    bun: { entrypoint: "generated/src/index.ts", minify: true, external: ["@silvia-odwyer/photon-node", "@firecrawl/anydoc", "@firecrawl/anydoc-wasm", "just-bash"] },
    copy: {
      "../../build/desktop/ffmpeg/ffmpegWorker.js": "bun/ffmpegWorker.js",
      "../../build/desktop/sandbox/sandboxProcess.js": "bun/sandboxProcess.js",
      "../../build/desktop/node_modules": "bun/node_modules",
      "../../build/desktop/photon": "bun/node_modules/@silvia-odwyer/photon-node",
      "../../build/mcp": "mcp",
      "../../build/web": "views/mainview",
      "../../build/tools": "tools",
      "../../build/nodes": "nodes",
      "../../build/ext": "ext",
      "../../packages/providers/src": "providers",
      "../../packages/skills": "skills",
      "../../LICENSE": "LICENSE",
      "../../packages/i18n/src/elementPlus/license.txt": "licenses/elementPlus.txt",
      "../../packages/startup/assets/startup.json": "startup/startup.json",
      "../../packages/startup/assets/license.txt": "startup/license.txt",
      "../../packages/startup/assets/macX64": "startup/macX64",
    },
    buildFolder: "../../build/desktop/macIntel",
    artifactFolder: "../../build/desktop/artifacts/macX64",
    mac: {
      icons: "../../packages/assets/logo.iconset",
      entitlements: { "com.apple.security.device.audio-input": true },
      // ACT: 原生 SDK 已预留签名空间，但 Intel 的 Developer ID 签名与公证能力尚未验证，正式渠道阻塞，不要直接改为 true。
      // release.ts 要求 compat/macIntel/verified-macX64.txt 验证证据文件才允许创建非内部渠道发布快照；
      // 完成 Intel 签名+公证实机验证并把 arch/verifiedAt 写入该文件后，才能开启 codesign/notarize 并在 CI 重新验证。
      // 内部测试一律走 allowUnsigned 渠道（release.yml 强制 prerelease、不标记 latest）。
      codesign: false,
      notarize: false,
    },
  },
  release: shared.release,
  scripts: {
    preBuild: "syncSdk.ts",
    postBuild: "../../apps/desktop/scripts/localizeMac.ts",
    postWrap: "../../apps/desktop/scripts/localizeMac.ts",
  },
} satisfies ElectrobunConfig;
