import { resolve } from "node:path";
import { existsSync, readFile, rm } from "@easyvideogen/file";
import { build } from "vite";

const webRoot = resolve(import.meta.dirname, "..");
const declarationPath = resolve(webRoot, "src/types/components.d.ts");
const settleMs = 500;
const deadline = Date.now() + 30_000;

const readDeclaration = async () => existsSync(declarationPath) ? await readFile(declarationPath, "utf8") : "";

// ACT: 每次从空声明开始，只做组件类型发现且不产出构建文件；声明由现有 Vite 组件解析器在转换模板时写出。
await rm(declarationPath, { force: true });
await build({
  root: webRoot,
  configFile: resolve(webRoot, "vite.config.ts"),
  logLevel: "error",
  build: { write: false, emptyOutDir: false },
});

let content = "";
let stableSince = Date.now();
let settled = false;
while (Date.now() < deadline) {
  const current = await readDeclaration();
  if (current && current === content) {
    if (Date.now() - stableSince >= settleMs) {
      settled = true;
      break;
    }
  } else {
    content = current;
    stableSince = Date.now();
  }
  await Bun.sleep(100);
}
if (!settled) throw new Error("等待 Web 组件声明 src/types/components.d.ts 生成超时");
