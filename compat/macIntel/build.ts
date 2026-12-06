import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "@easyvideogen/file";
import { dirname, relative, resolve } from "node:path";
import sharedConfig from "../../electrobun.config";
import prepareMacDmg from "../../apps/desktop/scripts/macDmg";

const projectDir = resolve(import.meta.dir, "../..");
const compatDir = import.meta.dir;
const generatedDir = resolve(compatDir, "generated");
const mode = process.argv[2];
if (process.argv.length !== 3 || !["build", "dev"].includes(mode!)) {
  throw new Error("用法：bun compat/macIntel/build.ts <build|dev>");
}
if (process.platform !== "darwin" || process.arch !== "x64") {
  throw new Error("Intel 构建需要 macOS x64。");
}
// ACT: 只检查 prepareNative 重编的组件；官方件重装依赖后会带回高版本 minos，先拦下避免打包阶段才报错。
// dawn/bsdiff/bspatch/bun 不在此列：或不进发布包，或官方件本身达标，最终防线仍是打包后 localizeMac 对 .app 的扫描。
const minosPattern = /cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform \d+\s+minos ([\d.]+)|cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([\d.]+)/g;
function assertNativeDeploymentTarget(path: string) {
  const result = Bun.spawnSync(["otool", "-l", path]);
  if (result.exitCode !== 0) return;
  const versions = [...result.stdout.toString().matchAll(minosPattern)].map(match => match[1] ?? match[2] ?? "");
  const exceeded = versions.some(version => {
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(part => Number.parseInt(part, 10) || 0);
    return major > 13 || (major === 13 && (minor > 0 || patch > 0));
  });
  if (exceeded) {
    throw new Error(`原生组件最低系统版本超过 macOS 13.0：${path}（${versions.join(", ")}）。请先运行 bun compat/macIntel/prepareNative.ts。`);
  }
}
for (const component of ["launcher", "extractor", "libasar.dylib", "libNativeWrapper.dylib", "zig-asar", "zig-zstd"]) {
  const path = resolve(compatDir, "node_modules/electrobun/dist-macos-x64", component);
  if (existsSync(path)) assertNativeDeploymentTarget(path);
}
// ACT: 只清理脚本固定生成目录；源文件和独立 SDK 安装不在清理范围内。
rmSync(generatedDir, { recursive: true, force: true });
mkdirSync(generatedDir, { recursive: true });
writeFileSync(resolve(generatedDir, "config.json"), JSON.stringify({
  app: sharedConfig.app,
  build: { bunVersion: sharedConfig.build.bunVersion },
  release: sharedConfig.release,
}, null, 2) + "\n");
writeFileSync(resolve(generatedDir, "electrobun.ts"), `import { Utils } from "electrobun/bun";
export * from "electrobun/bun";
export { default } from "electrobun/bun";
export { default as Updater } from "../updater";
// ACT: 1.18.1 原生退出函数固定使用退出码 0，无法转交 2.0 的退出码参数。
const utils = { ...Utils, quit: (exitCode?: number) => { void exitCode; Utils.quit(); } };
export { utils as Utils };
`);

function modulePath(from: string, to: string) {
  return relative(dirname(from), to).replaceAll("\\", "/");
}

// ACT: 复制后仍从原桌面包解析工作区依赖和 Express，避免依赖因源码移动而丢失。
const sourceDir = resolve(generatedDir, "src");
cpSync(resolve(projectDir, "apps/desktop/src"), sourceDir, { recursive: true });
for (const target of new Bun.Glob("**/*.ts").scanSync({ cwd: sourceDir, absolute: true })) {
  const code = readFileSync(target, "utf8")
    .replace(/(["'])electrobun\/main\1/g, () => JSON.stringify(modulePath(target, resolve(generatedDir, "electrobun.ts"))))
    .replace(/(["'])(@easyvideogen\/[^"']+|express)\1/g, (_match, _quote, specifier) => JSON.stringify(modulePath(target, Bun.resolveSync(specifier, resolve(projectDir, "apps/desktop")))));
  writeFileSync(target, code);
}
const cli = resolve(compatDir, "node_modules/electrobun/bin/electrobun.cjs");
if (mode === "build") await prepareMacDmg();
await $`${process.execPath} ${cli} ${mode} ${mode === "build" ? ["--env=stable"] : []}`.cwd(compatDir);
