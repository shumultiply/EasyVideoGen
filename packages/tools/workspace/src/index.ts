import { z } from "zod";
import type { ToolDefinition, ToolFiles, ToolPlugin } from "@easyvideogen/tools-scaffold/runtime";
import { createSearchTools } from "./search";

const configSchema = z.object({ readOnly: z.boolean().default(false) }).strict();
const downloadImageSchema = z.object({ url: z.string().trim().min(1).max(8192).describe("公开 HTTP(S) 图片直链") }).strict();
const canvasWriteHint = "这是画布文件，必须使用画布专用工具修改，不能通过 write/edit 直接写入。";

function isCanvasSnapshot(content: string | Uint8Array) {
  try {
    const data = JSON.parse(typeof content === "string" ? content : new TextDecoder().decode(content)) as { easyvideogenCanvas?: unknown } | null;
    return !!data && typeof data === "object" && !Array.isArray(data) && data.easyvideogenCanvas === true;
  } catch {
    return false;
  }
}

const plugin: ToolPlugin = {
  validateConfig: config => configSchema.parse(config),
  createTools({ cwd, config, files, resolvePath, sdk }) {
    const { readOnly } = configSchema.parse(config);
    // ACT: 画布 JSON 只能由画布协议写入；通用 write/edit 按文件内容标记拦截，读取路径不受影响。
    const writeFile: ToolFiles["writeFile"] = async (path, content, exclusive) => {
      if (/\.json$/i.test(path)) {
        if (isCanvasSnapshot(content)) throw new Error(canvasWriteHint);
        let existing: Uint8Array | undefined;
        try { existing = await files.readFile(path, true); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (existing && isCanvasSnapshot(existing)) throw new Error(canvasWriteHint);
      }
      await files.writeFile(path, content, exclusive);
    };
    const tools: ToolDefinition[] = [
      sdk.defineTool(sdk.createReadToolDefinition(cwd, { operations: {
        readFile: path => files.readFile(path, true),
        access: path => files.access(path, true),
        detectImageMimeType: path => files.detectImageMimeType(path, true),
      } })),
      sdk.defineTool(sdk.createLsToolDefinition(cwd, { operations: {
        exists: async path => {
          try { await files.access(path, true); return true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
        },
        stat: path => files.stat(path, true),
        readdir: path => files.readdir(path, true),
      } })),
      ...createSearchTools({ cwd, files, resolvePath }),
    ];
    if (!readOnly) {
      tools.splice(1, 0,
        sdk.defineTool(sdk.createWriteToolDefinition(cwd, { operations: {
          writeFile,
          mkdir: path => files.mkdir(path, true),
        } })),
        sdk.defineTool(sdk.createEditToolDefinition(cwd, { operations: { readFile: files.readFile, access: files.access, writeFile } })),
      );
      tools.push({
        name: "downloadImage",
        label: "下载图片",
        description: "下载公开 HTTP(S) 图片并保存到当前工作区，返回工作区相对路径和 MIME 类型。支持 PNG、JPEG、WebP、GIF、AVIF、BMP，单张不超过 20 MB；不支持需要登录的图片、SVG、本机和内网地址。输出路径由宿主决定，无需指定目录。",
        promptSnippet: "将远程图片下载到工作区，返回可用于本地预览和参考素材的相对路径。",
        promptGuidelines: ["保存远程图片时使用 downloadImage，不用 web_fetch、write 或 FFmpeg 下载；成功后使用返回的工作区相对路径展示 Markdown 图片，例如 ![图片](<assets/chatImages/文件名.jpg>)。"],
        parameters: z.toJSONSchema(downloadImageSchema, { io: "input", target: "draft-07" }),
        executionMode: "sequential",
        async execute(toolCallId, params, signal) {
          // ACT: 位置参数由宿主回调签名固定；本工具不需要调用 id，显式忽略。
          void toolCallId;
          signal?.throwIfAborted();
          const { url } = downloadImageSchema.parse(params);
          const result = await files.importImage(url);
          signal?.throwIfAborted();
          return {
            content: [{ type: "text", text: `图片已保存到工作区：${result.path}\nMIME 类型：${result.mimeType}\n![下载图片](<${result.path}>)` }],
            details: result,
          };
        },
      });
    }
    return tools.map(tool => ({
      ...tool,
      promptGuidelines: [
        ...(tool.promptGuidelines ?? []),
        ...(readOnly ? ["当前文件工具只支持读取、列出和搜索，不能用它们写入或编辑文件；其他工具的能力以各自说明为准。"] : []),
      ],
    }));
  },
};

export default plugin;
