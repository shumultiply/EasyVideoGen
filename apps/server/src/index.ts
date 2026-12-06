import { resolve } from "node:path";
import { createApp } from "./app";
import config from "../../../electrobun.config";

// ACT: 进程级异常兜底在 createApp 内注册，独立服务与桌面端宿主同样被覆盖。

const startTime = Date.now();
const realPort = Number(process.env.EASYVIDEOGEN_SERVER_PORT || 3000);
if (!Number.isInteger(realPort) || realPort < 1 || realPort > 65535) throw new Error("EASYVIDEOGEN_SERVER_PORT 必须是 1–65535 之间的整数");
// ACT: 默认只监听回环地址，局域网内其他设备无法直连本机接口；
// 容器或确有局域网部署需求时用 EASYVIDEOGEN_SERVER_HOST 显式指定（容器内需 0.0.0.0）。
const listenHost = process.env.EASYVIDEOGEN_SERVER_HOST ?? "127.0.0.1";
// 源码位于 apps/server/src，生产构建位于 build/server，均从文件位置定位根目录。
const fromSource = import.meta.path.endsWith(".ts");
const appDirectory = resolve(import.meta.dirname, fromSource ? "../../.." : "../..");
const dataDirectory = process.env.EASYVIDEOGEN_DATA_DIR ?? resolve(appDirectory, "data");
const app = await createApp({
  webRoot: resolve(appDirectory, "build/web"),
  appVersion: config.app.version,
  dataDirectory,
  toolsRoot: resolve(appDirectory, "build/tools"),
  nodesRoot: resolve(appDirectory, "build/nodes"),
  extRoot: resolve(appDirectory, "build/ext"),
  providersRoot: resolve(appDirectory, fromSource ? "packages/providers/src" : "build/providers"),
  skillsRoot: resolve(appDirectory, fromSource ? "packages/skills" : "build/skills"),
});
const { initializeMcpRuntime } = await import("./utils/mcp/runtime");
// ACT: MCP 运行信息与启动日志使用回环地址；绑定通配地址时回环同样可达，绑定具体地址时即该地址。
const localOrigin = `http://${listenHost === "0.0.0.0" || listenHost === "::" ? "127.0.0.1" : listenHost}:${realPort}`;
app.listen(realPort, listenHost, async (error?: Error) => {
  if (error) {
    // ACT: 此前 throw 会变成 unhandledRejection，bun --watch 下反复崩溃刷屏；改为明确提示后直接退出。
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      console.error(`[启动失败]: 端口 ${realPort} 已被占用，可能是上次开发未退干净的残留进程，在仓库根目录执行 \`bun run stop\` 清理后重启。`);
    } else {
      console.error("[启动失败]:", error);
    }
    process.exit(1);
  }
  await initializeMcpRuntime(app, localOrigin, resolve(appDirectory, fromSource ? "packages/mcp/src/stdio.ts" : "build/mcp/stdio.js"));
  // ACT: 工作台调度只在监听成功后启动，不在 createApp 内启动；SIGTERM/SIGINT 时停止 tick。
  await (await import("./workbench")).start();
  console.log(`[服务启动成功]: ${localOrigin}`);
  console.log(`[启动耗时]: ${(Date.now() - startTime).toFixed(2)}ms`);
});

// ACT: 退出时停止 tick，正在跑的轮次下次启动按恢复表续跑。
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => { void import("./workbench").then(({ stop }) => stop()).finally(() => process.exit(0)); });
}
