import { mkdirSync, writeAtomic } from "@easyvideogen/file";
import { resolve } from "node:path";
import sharedConfig from "../../electrobun.config";

const generatedDir = resolve(import.meta.dir, "generated");

// ACT: 只写类型检查依赖的两个文件；生成的源码副本和旧文件清理由构建脚本负责。
export default async function prepareTypes() {
  mkdirSync(generatedDir, { recursive: true });
  await writeAtomic(resolve(generatedDir, "config.json"), JSON.stringify({
    app: sharedConfig.app,
    release: sharedConfig.release,
  }, null, 2) + "\n");
  await writeAtomic(resolve(generatedDir, "electrobun.ts"), `import { Utils } from "electrobun/bun";
export * from "electrobun/bun";
export { default } from "electrobun/bun";
export { default as Updater } from "../updater";
// ACT: 1.18.1 原生退出函数固定使用退出码 0，无法转交 2.0 的退出码参数。
const utils = { ...Utils, quit: (exitCode?: number) => { void exitCode; Utils.quit(); } };
export { utils as Utils };
`);
}

if (import.meta.main) await prepareTypes();
