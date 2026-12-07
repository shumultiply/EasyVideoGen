import { readdir, readFile, writeAtomic, mkdir } from "@easyvideogen/file";
import { resolve, relative } from "node:path";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { parse as parseSfc } from "@vue/compiler-sfc";
import { collectMessages } from "./transform";
import { escapeMessageText } from "./index";

const root = resolve(import.meta.dirname, "../../..");
const catalog = new Map<string, Set<string>>();
const chinese = /[\u3400-\u9fff]/;
function add(message: string, path: string) {
  if (!chinese.test(message) || !message.trim()) return;
  const locations = catalog.get(message) ?? new Set<string>();
  locations.add(relative(root, path).replaceAll("\\", "/"));
  catalog.set(message, locations);
}
async function scan(directory: string) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, item.name);
    if (item.isDirectory()) { if (!["node_modules", "installer", "locales", "dist"].includes(item.name)) await scan(path); continue; }
    // ACT: 供应商/插件生成提示词是给模型的固定契约，不进入界面文案抽取（textProviderPrompt 亦命中 providerPrompt）。
    if (!/\.(ts|vue)$/.test(item.name) || /(?:\.d\.ts|providerPrompt|pluginConvertPrompt|systemPrompt)\./i.test(item.name) || /packages[\\/]ffmpeg[\\/]src[\\/]browser\.ts$/.test(path)) continue;
    const source = await readFile(path, "utf8");
    // ACT: 宿主转换只覆盖 apps/web；扩展通过 @easyvideogen/i18n 的 translate 自行显示文案，同样需要静态来源，
    // 因此把显式接入 i18n 的源码按 Web 规则收集，避免只靠手写字典或运行时遗漏。
    if (/apps[\\/]web/.test(path) || /@easyvideogen\/i18n/.test(source)) {
      for (const message of collectMessages(source, path)) add(message, path);
    }
    const scripts = item.name.endsWith(".vue")
      ? (() => { const { descriptor } = parseSfc(source); return [descriptor.script?.content, descriptor.scriptSetup?.content].filter(Boolean) as string[]; })()
      : [source];
    for (const script of scripts) {
      const ast = parse(script, { sourceType: "module", plugins: ["typescript"] });
      const backend = /(?:apps[\\/](?:server|desktop)|packages[\\/](?:mcp|ffmpeg))/.test(path);
      // ACT: 工具定义的 description/prompt 是给模型的调用说明，不是界面文案；这里只收工具主动抛出的错误，
      // 以及显式的 t/msg/translate。否则每次抽取都会把新增工具提示词整批塞进 Web 字典。
      const toolErrorOnly = /apps[\\/]server[\\/]src[\\/]agent[\\/]tools[\\/](?!index\.ts$)/.test(path);
      const errorMessage = (node: Node, parents: Node[]) => {
        const parent = parents.at(-1);
        return parent?.type === "NewExpression" && parent.callee.type === "Identifier" && parent.callee.name === "Error" && parent.arguments.some(argument => argument === node);
      };
      const templateMessage = (template: { quasis: { value: { cooked?: string | null; raw: string } }[]; expressions: unknown[] }) =>
        template.quasis.map((part, index) => (template.expressions.length ? escapeMessageText(part.value.cooked ?? part.value.raw) : part.value.cooked ?? part.value.raw)
          + (index < template.expressions.length ? `{${index}}` : "")).join("");
      const visit = (node: Node, parents: Node[] = []) => {
        const owner = [...parents].reverse().find(parent => parent.type === "VariableDeclarator" || parent.type === "ObjectProperty");
        const name = owner?.type === "VariableDeclarator" && owner.id.type === "Identifier" ? owner.id.name
          : owner?.type === "ObjectProperty" && owner.key.type === "Identifier" ? owner.key.name : "";
        const protectedMessage = /(?:prompt|instructions|rawCode|sourceCode)/i.test(name);
        if (node.type === "TaggedTemplateExpression" && node.tag.type === "Identifier" && ["t", "msg"].includes(node.tag.name)) {
          add(templateMessage(node.quasi), path);
        }
        if (toolErrorOnly && node.type === "TemplateLiteral" && errorMessage(node, parents)) add(templateMessage(node), path);
        if (node.type === "CallExpression" && node.callee.type === "Identifier" && ["translate", "translateMessage"].includes(node.callee.name) && node.arguments[0]?.type === "StringLiteral") add(node.arguments[0].value, path);
        // ACT: 服务端这里只提取候选字典，不改业务字符串；真正翻译仅发生于明确的系统文案出口。
        if (!protectedMessage && backend && node.type === "StringLiteral" && node.value.length < 1200 && !node.value.includes("```") && (!toolErrorOnly || errorMessage(node, parents))) {
          const parent = parents.at(-1);
          if (!(parent?.type === "ObjectProperty" && parent.key === node)) add(node.value, path);
        }
        for (const [key, value] of Object.entries(node)) {
          if (["loc", "start", "end", "comments", "tokens"].includes(key)) continue;
          if (Array.isArray(value)) for (const child of value) { if (child && typeof child.type === "string") visit(child, [...parents, node]); }
          else if (value && typeof value === "object" && "type" in value) visit(value as Node, [...parents, node]);
        }
      };
      visit(ast.program);
    }
  }
}
for (const path of ["apps/web/src", "apps/server/src", "apps/desktop/src", "packages/mcp/src", "packages/ffmpeg/src", "packages/ext"]) await scan(resolve(root, path));
// ACT: 宿主节点菜单直接显示插件 metadata.displayName（运行时由 /api/nodes/get 返回），
// Web 源码中没有对应的显示语句，无法静态抽取。内置生成节点的名称属于界面文案，
// 在抽取器显式登记；新增内置节点时补充对应 vite.config.ts。
const pluginNodeMessages = [
  ["图片生成", "packages/nodes/imageGenerationNode/vite.config.ts"],
  ["视频生成", "packages/nodes/videoGenerationNode/vite.config.ts"],
] as const;
for (const [message, path] of pluginNodeMessages) add(message, resolve(root, path));
const messages = Object.fromEntries([...catalog].sort(([left], [right]) => left.localeCompare(right, "zh-CN")).map(([message]) => [message, message]));
await mkdir(resolve(import.meta.dirname, "locales"), { recursive: true });
await writeAtomic(resolve(import.meta.dirname, "locales/zhCn.json"), JSON.stringify(messages, null, 2) + "\n");
await writeAtomic(resolve(import.meta.dirname, "messageSources.json"), JSON.stringify(Object.fromEntries([...catalog].map(([key, value]) => [key, [...value]])), null, 2) + "\n");
console.log(`Extracted ${catalog.size} messages`);
