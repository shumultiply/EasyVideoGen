import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from "@easyvideogen/file";
import { dirname, resolve } from "node:path";
import copyDocumentPackages from "../../server/scripts/copyDocumentPackages";
import copySandboxPackages from "../../server/scripts/copySandboxPackages";
import prepareMacDmg from "./macDmg";

const projectDir = resolve(import.meta.dir, "../../..");
const mode = process.argv[2];
if (process.argv.length !== 3 || !["build", "dev", "typecheck", "package"].includes(mode!)) {
  throw new Error("用法：bun apps/desktop/scripts/build.ts <build|dev|typecheck|package>");
}
const isMac = process.platform === "darwin";
const isIntelMac = isMac && process.arch === "x64";
// ACT: typecheck 只读取当前源码和已有 SDK 文件，不安装依赖或生成文件。
if (mode === "typecheck") {
  const required = isIntelMac
    ? [
      resolve(projectDir, "compat/macIntel/node_modules/electrobun"),
      resolve(projectDir, "compat/macIntel/generated/config.json"),
      resolve(projectDir, "compat/macIntel/generated/electrobun.ts"),
    ]
    : [resolve(projectDir, ".hutch/devkit/api/sdks/main/index.ts")];
  const missing = required.filter(path => !existsSync(path));
  if (missing.length > 0) {
    const prepareHint = isIntelMac
      ? "请先执行：bun install --cwd compat/macIntel --frozen-lockfile && bun compat/macIntel/prepareTypes.ts"
      : "请先准备与依赖锁匹配的 .hutch SDK。";
    throw new Error(`桌面类型检查缺少以下路径：\n${missing.join("\n")}\n${prepareHint}`);
  }
  await $`${process.execPath} run tsc --project ${isIntelMac ? "compat/macIntel/tsconfig.json" : "apps/desktop/tsconfig.json"}`.cwd(projectDir);
  process.exit(0);
}
if (!(isMac && ["x64", "arm64"].includes(process.arch)) && !(process.platform === "win32" && process.arch === "x64")) {
  throw new Error("桌面构建需要 Windows x64 或 macOS x64/arm64 环境。");
}
// ACT: Intel 兼容构建使用独立的 1.18.1 与独立锁文件，根目录 bun install 不会安装它。
// 先确认 CLI 再动手，避免构建完 Web 等产物后才在 compat 脚本深处报 Module not found。
const cli = resolve(isIntelMac ? resolve(projectDir, "compat/macIntel") : resolve(projectDir, "apps/desktop"), "node_modules/electrobun/bin/electrobun.cjs");
if (!existsSync(cli)) {
  throw new Error(isIntelMac
    ? "缺少 Intel 兼容 SDK，请先在仓库根目录执行：bun install --cwd compat/macIntel --frozen-lockfile"
    : "缺少桌面端依赖，请先在仓库根目录执行：bun install --frozen-lockfile");
}
if (mode === "dev") process.env.EASYVIDEOGEN_DATA_DIR = resolve(projectDir, "data");
if (isMac) {
  const startupTarget = isIntelMac ? "macX64" : "macArm64";
  for (const name of ["libthorvg.dylib", "nativeSplash.dylib"]) {
    if (!existsSync(resolve(projectDir, "packages/startup/assets", startupTarget, name))) {
      throw new Error("缺少当前架构的 macOS 启动库，请先运行 bun packages/startup/scripts/buildMac.ts，再重新构建桌面应用。");
    }
  }
}
const ffmpegBuild = await Bun.build({
  entrypoints: [resolve(projectDir, "packages/ffmpeg/src/ffmpegWorker.ts")],
  outdir: resolve(projectDir, "build/desktop/ffmpeg"),
  target: "bun",
  minify: true,
});
if (!ffmpegBuild.success) throw new AggregateError(ffmpegBuild.logs, "FFmpeg 执行线程构建失败。");
const sandboxBuild = await Bun.build({
  entrypoints: [resolve(projectDir, "packages/tools/sandbox/src/sandboxProcess.ts")],
  outdir: resolve(projectDir, "build/desktop/sandbox"),
  target: "bun",
  minify: true,
  external: ["just-bash"],
});
if (!sandboxBuild.success) throw new AggregateError(sandboxBuild.logs, "沙盒执行进程构建失败。");
if (!isMac) {
  const startupBuild = await Bun.build({
    entrypoints: [resolve(projectDir, "packages/startup/src/windowsSplashWorker.ts")],
    outdir: resolve(projectDir, "build/desktop/startup"),
    target: "bun",
    minify: true,
  });
  if (!startupBuild.success) throw new AggregateError(startupBuild.logs, "启动动画线程构建失败。");
  const protocolDir = resolve(projectDir, "build/desktop/protocol");
  const csc = resolve(process.env.WINDIR!, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  mkdirSync(protocolDir, { recursive: true });
  await $`${csc} /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll /out:${resolve(protocolDir, "startupLauncher.exe")} ${resolve(projectDir, "apps/desktop/native/startupLauncher.cs")}`;
  await $`${csc} /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll /out:${resolve(protocolDir, "protocolLauncher.exe")} ${resolve(projectDir, "apps/desktop/native/protocolLauncher.cs")}`;
  await $`${csc} /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /out:${resolve(protocolDir, "saveFileDialog.exe")} ${resolve(projectDir, "apps/desktop/native/saveFileDialog.cs")}`;
  await $`${csc} /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:Microsoft.CSharp.dll /out:${resolve(protocolDir, "updateHelper.exe")} ${resolve(projectDir, "apps/desktop/native/updateHelper.cs")}`;
}
for (const script of mode === "dev" ? ["dev:plugins"] : [
  "build:tools",
  "build:nodes",
  "build:ext",
]) {
  await $`${process.execPath} run ${script}`.cwd(projectDir);
}
await $`${process.execPath} run --filter @easyvideogen/web build`.cwd(projectDir);
await $`${process.execPath} run --filter @easyvideogen/mcp build`.cwd(projectDir);
// ACT: 在复制 Web 产物进桌面包之前生成第三方许可声明，确保 views/mainview/licenses 带上它。
await $`${process.execPath} run licenses`.cwd(projectDir);
const agentDirectory = dirname(realpathSync(Bun.resolveSync("@earendil-works/pi-coding-agent", resolve(projectDir, "apps/server"))));
const photonDirectory = dirname(Bun.resolveSync("@silvia-odwyer/photon-node", agentDirectory));
const photonOutput = resolve(projectDir, "build/desktop/photon");
rmSync(photonOutput, { recursive: true, force: true });
cpSync(photonDirectory, photonOutput, { recursive: true });
await copyDocumentPackages(resolve(projectDir, "build/desktop/node_modules"));
await copySandboxPackages(resolve(projectDir, "build/desktop/node_modules"));
if (isIntelMac) {
  // ACT: 共用插件和 Web 构建；Intel Mac 仅将 SDK 适配交给独立的 1.18.1。
  await $`${process.execPath} ${resolve(projectDir, "compat/macIntel/build.ts")} ${mode === "package" ? "build" : mode}`.cwd(projectDir);
  process.exit(0);
}
if (isMac && mode !== "dev") await prepareMacDmg();
// ACT: SDK 调用 Windows PowerShell 压缩产物，避免继承 PowerShell 7 的同名模块。
const buildEnv = { ...process.env };
if (!isMac && mode !== "dev") buildEnv.PSModulePath = resolve(process.env.WINDIR!, "System32/WindowsPowerShell/v1.0/Modules");
await $`${process.execPath} ${cli} ${mode === "dev" ? "dev" : "build"} ${mode === "dev" ? [] : ["--env=stable"]}`.cwd(projectDir).env(buildEnv);
if (mode === "package" && !isMac) {
  await $`${process.execPath} ${resolve(import.meta.dir, "packageWindows.ts")}`.cwd(projectDir).env(buildEnv);
}
