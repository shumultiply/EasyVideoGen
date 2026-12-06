import { copyFileSync, mkdirSync, readFileSync } from "@easyvideogen/file";
import { dirname, resolve } from "node:path";

// ACT: 1.18.1 的 prepare 会用核心包覆盖 dist-macos-x64/api，安装期补丁只能保证 dist；
// 构建前从已打补丁的 dist 同步，确保 Intel 目录也使用同一份 native.ts。
const sdkDir = resolve(import.meta.dir, "node_modules/electrobun");
const source = resolve(sdkDir, "dist/api/bun/proc/native.ts");
const target = resolve(sdkDir, "dist-macos-x64/api/bun/proc/native.ts");
const code = readFileSync(source, "utf8");
if (!code.includes("function callbackString")) throw new Error("Electrobun native.ts 缺少 callbackString 补丁，请重新执行 bun install。");
mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);
console.log(`已同步 Electrobun Intel native.ts：${target}`);
