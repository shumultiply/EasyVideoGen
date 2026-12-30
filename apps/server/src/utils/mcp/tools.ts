import { t } from "@/lib/i18n";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { realpath, stat, mkdir, readdir, readFile } from "@easyvideogen/file";
import { z } from "zod";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import type { McpTool } from "@easyvideogen/mcp";
import { createAgentTools } from "@/agent/tools";
import { timelinePureEditNames } from "@easyvideogen/node-shared/timeline";
import { run as runAgent } from "@/agent";
import conf from "@/utils/conf";
import { callControl, getConnection, getMcpRequestScope, listConnections } from "@/utils/mcp/control";
import { appOperations, runAppOperation } from "@/utils/mcp/operations";
import { mcpScopeDenial, visibleAppOperations } from "@/utils/mcp/scopePolicy";
import { timelineMcpTools } from "@/utils/mcp/timeline";
import { listTools } from "@/utils/plugins/tools";
import { assertPublicWorkspacePath, assertPublicWorkspaceTree, internalWorkspaceDirectory, isWithin, lockWorkspaceFiles, protectWorkspaceRoot, renameWorkspaceFile, removeWorkspaceFile, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { getRuntimePlatform } from "@/lib/platform";
import { thinkingLevels } from "@/lib/modelReasoning";

const targetSchema = z.strictObject({ connectionId: z.uuid().optional(), directory: z.string().min(1).max(4096).optional(), canvasId: z.string().min(1).max(256).optional() });
const requestSchema = z.strictObject({ target: targetSchema.optional(), args: z.record(z.string(), z.unknown()) });
let authorizationController = new AbortController();
for (const key of ["settings.mcp.enabled", "settings.mcp.token", "settings.mcp.managementToken"] as const) conf.onDidChange(key, () => {
  authorizationController.abort();
  authorizationController = new AbortController();
});
// ACT: MCP 共用 bearer 凭证而没有独立会话 ID；本进程只从已认证页面同步的项目列表累积授权目录，进程重启后清空。
const selectedWorkspaceDirectories = new Set<string>();

async function rememberProjectDirectories() {
  for (const { state } of listConnections()) {
    for (const project of state.projectList) {
      if (!isAbsolute(project.directory)) continue;
      try { selectedWorkspaceDirectories.add(await realpath(project.directory)); }
      catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
  }
}

async function resolveDirectory(directory?: string) {
  if (!directory || !isAbsolute(directory)) throw new Error("请在 target.directory 指定绝对工作目录，或先打开项目");
  const path = await realpath(directory);
  if (!(await stat(path)).isDirectory()) throw new Error("工作目录不是文件夹");
  if (getRuntimePlatform().local) {
    await rememberProjectDirectories();
    if (![...selectedWorkspaceDirectories].some(workspace => isWithin(workspace, path))) {
      throw Object.assign(new Error("MCP 只能访问已授权项目目录内的工作区"), { status: 403 });
    }
    selectedWorkspaceDirectories.add(path);
  } else {
    const root = await realpath(resolve(dirname(conf.path), "workspaces"));
    if (!isWithin(root, path)) throw new Error("服务器部署只能使用 data/workspaces 内的工作区");
  }
  return path;
}

async function resolveTarget(target: z.infer<typeof targetSchema> = {}, requireDirectory = true) {
  const requestedDirectory = target.directory ? await resolveDirectory(target.directory) : undefined;
  const connection = getConnection(target.connectionId, requestedDirectory);
  if (target.connectionId && requestedDirectory && connection?.state.directory !== requestedDirectory) throw new Error("目标页面的工作区已切换，请重新获取 getAppState");
  if (target.canvasId && connection?.state.canvasId !== target.canvasId) throw new Error("目标画布已切换，请重新获取 getAppState");
  const directory = requireDirectory ? requestedDirectory ?? await resolveDirectory(connection?.state.directory ?? undefined) : undefined;
  return { connection, directory };
}

function wrapTool(name: string, description: string, schema: object, execute: (args: Record<string, unknown>, target: z.infer<typeof targetSchema>, signal: AbortSignal) => Promise<unknown>): McpTool {
  // 插件 JSON Schema 的根引用在包裹后仍指向原来的参数对象。
  const argsSchema = JSON.parse(JSON.stringify(schema).replace(/"\$ref":"#(?=\/|")/g, '"$ref":"#/properties/args'));
  return {
    name, description,
    inputSchema: { type: "object", properties: { target: z.toJSONSchema(targetSchema), args: argsSchema }, required: ["args"], additionalProperties: false },
    async execute(input, signal) {
      const { args, target = {} } = requestSchema.parse(input);
      return execute(args, target, signal);
    },
  };
}

const uiSchemas = {
  openProject: z.strictObject({ directory: z.string().min(1).max(4096) }),
  switchPanel: z.strictObject({ panel: z.enum(["canvas", "document"]) }),
  getDocument: z.strictObject({}),
  openDocument: z.strictObject({ path: z.string().max(4096).optional(), canvasPath: z.string().max(4096).optional(), nodeId: z.string().max(256).optional(), handleId: z.string().max(256).optional() }),
  writeDocument: z.strictObject({ text: z.string().max(10_000_000), expectedText: z.string().max(10_000_000) }),
  getSettings: z.strictObject({}),
  updateSettings: z.strictObject({ patch: z.record(z.string(), z.json()).refine(patch => !["mcp", "stores"].some(key => Object.hasOwn(patch, key)), "不能通过 MCP 修改连接凭证或项目列表") }),
};
const uiDescriptions: Record<keyof typeof uiSchemas, string> = {
  openProject: "在目标 EasyVideoGen 页面打开已有工作目录，并等待工作区就绪；操作前获取 getAppState 的 connectionId。",
  switchPanel: "切换工作区的 canvas 画布或 document 文档面板，先保存当前编辑。",
  getDocument: "读取当前文档内容和选择状态。writeDocument 必须携带本次读取的 text 作为 expectedText。",
  openDocument: "打开工作区中的文档文件(path)，或画布中的文本节点(canvasPath、nodeId，可选handleId)。",
  writeDocument: "通过文档编辑器保存当前文档；expectedText 必须匹配当前内容，防止覆盖用户新输入。",
  getSettings: "读取页面当前设置，访问凭证脱敏。",
  updateSettings: "合并保存指定顶层设置项，同时更新页面；不修改 mcp 凭证与 stores 项目列表，嵌套设置应先读取再合并。",
};

const secretKey = /(?:api.?key|access.?token|refresh.?token|password|secret|authorization)$|^token$/i;

function redactMcpStdio(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return redactSecrets(value);
  const output = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretKey.test(key) ? (item ? "[REDACTED]" : "") : redactSecrets(item)]));
  const sourceArgs = (value as { args?: unknown }).args;
  const outputArgs = output.args;
  if (Array.isArray(sourceArgs) && Array.isArray(outputArgs)) {
    const runtimePathIndex = sourceArgs.indexOf("--runtime") + 1;
    if (runtimePathIndex > 0 && runtimePathIndex < outputArgs.length) outputArgs[runtimePathIndex] = "[REDACTED]";
  }
  return output;
}

function redactMcpRuntime(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return redactSecrets(value);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    secretKey.test(key) ? (item ? "[REDACTED]" : "")
      : ["file", "path"].includes(key.toLowerCase()) ? (item ? "[REDACTED]" : "")
        : key === "stdio" ? redactMcpStdio(item) : redactSecrets(item),
  ]));
}

export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    secretKey.test(key) ? (item ? "[REDACTED]" : "") : key === "mcpRuntime" ? redactMcpRuntime(item) : redactSecrets(item),
  ]));
}

async function assertFileNotOpen(directory: string, path: string) {
  const target = (await resolveWorkspacePath(directory, relative(directory, resolve(directory, path)), true)).path;
  for (const { state } of listConnections()) {
    if (state.directory !== directory) continue;
    const document = state.document as { selection?: { filePath?: string; canvasPath?: string } } | undefined;
    const openPaths = [state.canvasId, document?.selection?.filePath, document?.selection?.canvasPath];
    for (const file of openPaths) {
      if (!file) continue;
      const opened = (await resolveWorkspacePath(directory, relative(directory, resolve(directory, file)), true)).path;
      if (isWithin(target, opened)) throw new Error("文件正在 EasyVideoGen 中打开，请使用画布或文档工具修改，关闭后再执行文件操作");
    }
  }
}

function isCanvasSnapshot(content: string | Uint8Array) {
  try {
    const data = JSON.parse(typeof content === "string" ? content : new TextDecoder().decode(content)) as { easyvideogenCanvas?: unknown } | null;
    return !!data && typeof data === "object" && !Array.isArray(data) && data.easyvideogenCanvas === true;
  } catch {
    return false;
  }
}

async function assertNotCanvasFile(path: string, content: string | Uint8Array) {
  if (!/\.json$/i.test(path)) return;
  if (isCanvasSnapshot(content)) throw new Error("这是画布文件，必须使用画布专用工具修改，不能通过 workspaceFiles 直接写入");
  let existing: Uint8Array | undefined;
  try { existing = await readFile(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (existing && isCanvasSnapshot(existing)) throw new Error("这是画布文件，必须使用画布专用工具修改，不能通过 workspaceFiles 直接写入");
}

export async function getMcpTools(): Promise<McpTool[]> {
  const authorizationSignal = authorizationController.signal;
  const scope = getMcpRequestScope();
  let pluginError: string | undefined;
  const tools: McpTool[] = [{
    name: "getAppState", description: "列出连接的 EasyVideoGen 页面及其 connectionId、工作目录、画布、项目列表和节点能力。多个页面时必须用 target.connectionId 明确操作对象；无页面连接时只有显式 target.directory 的服务端工具可用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const workspaceRoot = resolve(dirname(conf.path), "workspaces");
      await mkdir(workspaceRoot, { recursive: true });
      return { connections: listConnections(), workspaceRoot, ...(pluginError ? { pluginError } : {}) };
    },
  }];
  for (const [name, schema] of Object.entries(uiSchemas)) {
    tools.push(wrapTool(name, uiDescriptions[name as keyof typeof uiSchemas], z.toJSONSchema(schema), async (input, target, signal) => {
      const args = schema.parse(input);
      const { connection, directory } = await resolveTarget(target, !["openProject", "getSettings", "updateSettings"].includes(name));
      if (!connection) throw new Error("请先打开 EasyVideoGen 桌面或网页");
      if (name === "openProject") await resolveDirectory((args as { directory: string }).directory);
      const result = await callControl(connection.id, name, args, signal, directory);
      return name === "getSettings" || name === "updateSettings" ? redactSecrets(result) : result;
    }));
  }
  const canvasStub: CanvasContext = { id: "mcp", tools: [], async call() { throw new Error("尚未绑定画布"); } };
  // ACT: MCP 时间轴能力走 utils/mcp/timeline.ts 的 timeline* 工具；工作目录可显式给 target.directory/args.directory，否则用已打开项目。
  for (const tool of timelineMcpTools) {
    if (tools.some(item => item.name === tool.name)) throw new Error(t`MCP 工具名称重复：${tool.name}`);
    tools.push(wrapTool(tool.name, tool.description, z.toJSONSchema(tool.parameters), async (input, target, signal) => {
      signal.throwIfAborted();
      const requested = (input as { directory?: unknown }).directory;
      if (requested !== undefined && typeof requested !== "string") throw new Error("directory 必须是工作目录的绝对路径");
      // ACT: 建议状态只读进程内账本，不依赖已打开项目或工作区目录；其余时间轴工具仍然需要目录。
      const needsDirectory = tool.name !== "timelineSuggestionStatus";
      let directory = typeof requested === "string" ? await resolveDirectory(requested) : "";
      if (!directory && needsDirectory) directory = (await resolveTarget(target)).directory!;
      return tool.execute(directory, input);
    }));
  }
  // ACT: 插件损坏时仍保留应用管理工具，允许读取错误并修复插件。
  const definitions = await createAgentTools(dirname(conf.path), canvasStub, undefined, false).catch(error => {
    pluginError = error instanceof Error ? error.message : String(error);
    return [];
  });
  // ACT: Agent 内置时间轴工具依赖活动 Web 面板上下文，MCP 不重复暴露；时间轴改用上面的 timeline* 工具读写已保存文档，
  // 避免同名能力出现两套授权、校验与落盘路径。
  const agentTimelineToolNames = new Set<string>(["getTimeline", "showTimeline", "getClip", "renderTimelineFrame", "exportTimelineOtio", "importTimelineOtio", "importTimelineFcpxml", "importTimelineEdl", "importTimelineMlt", "listCommands", "describeCommand", "runTimelineCommand", "previewTimelineEdits", "suggestTimelineEdits", "applyTimelineSuggestion", "applyTimelineEdits", "undoTimeline", "redoTimeline", "exportTimeline", ...timelinePureEditNames]);
  for (const definition of definitions) {
    if (agentTimelineToolNames.has(definition.name)) continue;
    if (tools.some(tool => tool.name === definition.name)) throw new Error(t`MCP 工具名称重复：${definition.name}`);
    tools.push(wrapTool(definition.name, [definition.description, ...(definition.promptGuidelines ?? [])].join("\n"), definition.parameters, async (args, target, signal) => {
      const { connection, directory } = await resolveTarget(target);
      if (["write", "edit"].includes(definition.name) && typeof args.path === "string") await assertFileNotOpen(directory!, args.path);
      const canvas: CanvasContext | undefined = connection ? {
        id: connection.state.canvasId ?? "mcp", tools: connection.state.tools,
        call: (request, callSignal) => callControl(connection.id, request.name, request.args, callSignal ?? signal, directory),
      } : undefined;
      const current = (await createAgentTools(directory!, canvas, undefined, false)).find(tool => tool.name === definition.name);
      if (!current) throw new Error("工具已禁用，或所需 EasyVideoGen 页面未连接，请重新读取工具列表");
      // ACT: 现有插件依赖 createTools 注入的宿主能力；MCP 没有 Pi 对话，访问会话能力时明确报错。
      const context = new Proxy({ cwd: directory, mode: "rpc", hasUI: false, model: undefined, signal }, {
        get(value, key) { if (Reflect.has(value, key)) return Reflect.get(value, key); throw new Error(t`MCP 不提供内置 Agent 会话能力：${String(key)}`); },
      }) as unknown as ExtensionContext;
      return current.execute(crypto.randomUUID(), args, signal, undefined, context);
    }));
  }
  const fileSchema = z.strictObject({
    action: z.enum(["list", "mkdir", "rename", "remove", "readBinary", "writeBinary"]), path: z.string().max(4096).default(""),
    target: z.string().max(4096).optional(), recursive: z.boolean().default(false),
    base64: z.string().max(28_000_000).base64().optional(), exclusive: z.boolean().default(true),
  });
  tools.push(wrapTool("workspaceFiles", "列出、创建目录、重命名或删除工作区文件；readBinary/writeBinary通过base64传输不超过20MB的媒体，写入默认不覆盖。文本读写复用已启用的文件工具；打开中的画布或文档必须通过专门工具修改。", z.toJSONSchema(fileSchema, { io: "input" }), async (input, target, signal) => {
    const args = fileSchema.parse(input);
    const workspaceTool = (await listTools()).find(tool => tool.name === "workspace");
    if (!workspaceTool?.enabled || workspaceTool.loadError) throw new Error("工作区文件工具未启用或加载失败");
    if (!["list", "readBinary"].includes(args.action) && "readOnly" in workspaceTool.config && workspaceTool.config.readOnly === true) throw new Error("当前工作区文件工具为只读模式");
    const { directory } = await resolveTarget(target);
    const source = await resolveWorkspacePath(directory!, args.path);
    signal.throwIfAborted();
    // ACT: 只读分支（list/readBinary）同样不能读 .agent 内部记录；此前只有下面的写分支有守卫。
    if (["list", "readBinary"].includes(args.action)) assertPublicWorkspacePath(directory!, source.path);
    if (args.action === "list") {
      // ACT: 根目录列表与公开 HTTP 列表同口径过滤内部记录目录名；进入 .agent 子树仍由上面的守卫拒绝。
      const atWorkspaceRoot = relative(directory!, source.path) === "";
      return (await readdir(source.path, { withFileTypes: true }))
        .filter(item => item.isFile() || item.isDirectory())
        .filter(item => !(atWorkspaceRoot && item.name.toLowerCase() === internalWorkspaceDirectory))
        .map(item => ({ name: item.name, type: item.isDirectory() ? "directory" : "file" }));
    }
    if (args.action === "readBinary") {
      const info = await stat(source.path);
      if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error("文件必须是不超过20MB的普通文件");
      return { path: args.path, base64: (await readFile(source.path, { signal })).toString("base64") };
    }
    protectWorkspaceRoot(directory!, source.path);
    // ACT: 公开的 workspaceFiles 工具不能改 .agent 内部记录（制作/会话/授权/桥账本只走领域入口）。
    assertPublicWorkspaceTree(directory!, source.path);
    await assertFileNotOpen(directory!, args.path);
    const destination = args.action === "rename" && args.target ? await resolveWorkspacePath(directory!, args.target) : undefined;
    if (args.action === "rename" && !destination) throw new Error("重命名需要提供 args.target");
    if (destination) {
      protectWorkspaceRoot(directory!, destination.path);
      destination.path = resolve(dirname(destination.path), basename(resolve(directory!, args.target!)));
      assertPublicWorkspacePath(directory!, destination.path);
    }
    const release = lockWorkspaceFiles([source.path, ...(destination ? [destination.path] : [])]);
    try {
      if (args.action === "writeBinary") {
        if (args.base64 === undefined) throw new Error("写入二进制文件需要 base64");
        const bytes = Buffer.from(args.base64, "base64");
        if (bytes.length > 20 * 1024 * 1024) throw new Error("文件不能超过20MB");
        await assertNotCanvasFile(source.path, bytes);
        await writeWorkspaceFile(source.path, bytes, args.exclusive);
      } else if (args.action === "mkdir") await mkdir(source.path);
      else if (destination) await renameWorkspaceFile(source.path, destination.path);
      else await removeWorkspaceFile(directory!, source.path, args.recursive);
    } finally { release(); }
    return { success: true };
  }));
  tools.push(wrapTool("listAppOperations", "按需查询插件、媒体供应商、素材库和 Agent 历史管理操作及其参数。先查询 schema，再调用 appOperation；只读令牌只列出查询类操作。", z.toJSONSchema(z.strictObject({ name: z.string().optional() })), async args => {
    return visibleAppOperations(scope, appOperations)
      .filter(item => !args.name || item.name === args.name)
      .map(({ name, description, parameters, path }) => {
        const schema = z.toJSONSchema(parameters);
        if (path.startsWith("/api/agent/")) {
          delete schema.properties?.directory;
          schema.required = schema.required?.filter(key => key !== "directory");
        }
        return { name, description, parameters: schema };
      });
  }));
  tools.push(wrapTool("appOperation", "执行 listAppOperations 公布的应用管理操作，parameters 必须符合对应 schema。文件与节点操作使用专门工具；安装来源、覆盖和卸载须符合用户请求；只读令牌只能执行查询类操作。", z.toJSONSchema(z.strictObject({ name: z.string(), parameters: z.record(z.string(), z.json()) })), async (args, target, signal) => {
    const operation = appOperations.find(item => item.name === args.name);
    if (!operation) throw new Error("应用操作不存在，请查询 listAppOperations");
    const parameters = { ...args.parameters as Record<string, unknown> };
    if (operation.path.startsWith("/api/agent/")) parameters.directory = (await resolveTarget(target)).directory;
    const result = await runAppOperation(operation.name, parameters, signal);
    const refreshErrors: string[] = [];
    if (operation.refresh) {
      const name = operation.refresh.nameField ? parameters[operation.refresh.nameField] : (result as { name?: string } | null)?.name;
      for (const connection of listConnections()) {
        try { await callControl(connection.id, "refreshResources", {
          type: operation.refresh.type, name,
          ...(operation.name === "deleteMediaProvider" ? { removedProviderId: (parameters.fileName as string).slice(0, -3) } : {}),
        }, signal); }
        catch (error) { refreshErrors.push(error instanceof Error ? error.message : String(error)); }
      }
    }
    return { result: redactSecrets(result), ...(refreshErrors.length ? { refreshErrors } : {}) };
  }));
  const runAgentSchema = z.strictObject({
    prompt: z.string().trim().min(1), providerId: z.string().min(1), modelId: z.string().min(1),
    sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(), thinkingLevel: z.enum(thinkingLevels).optional(),
  });
  tools.push(wrapTool("runAgent", "按用户请求调用 EasyVideoGen 内置 Agent，等待本轮完成并返回对话文件与回复；会使用配置的模型。外部 Agent 可直接操作其他工具，仅需要委托内置 Agent 时调用。支持 MCP 取消，历史保存到工作区。", z.toJSONSchema(runAgentSchema), async (input, target, signal) => {
    const args = runAgentSchema.parse(input);
    const { directory, connection } = await resolveTarget(target);
    const canvas: CanvasContext | undefined = connection ? {
      id: connection.state.canvasId ?? "mcp", tools: connection.state.tools,
      call: (request, callSignal) => callControl(connection.id, request.name, request.args, callSignal ?? signal, directory),
    } : undefined;
    const blocks = new Map<string, string>();
    let sessionFile = args.sessionFile;
    await runAgent({ ...args, cwd: directory!, canvas, signal }, event => {
      if (event.type === "session") sessionFile = event.file;
      if (event.type === "text") blocks.set(event.blockId, event.content ?? (blocks.get(event.blockId) ?? "") + (event.delta ?? ""));
    });
    return { sessionFile, text: [...blocks.values()].join("\n") };
  }));
  // ACT: MCP 只读/管理 scope 分离：只读令牌只暴露能力全部为 read 的工具，应用管理操作按 operation
  // 的读写性质过滤，写文件、生成、导出、外发与内置 Agent 都需要管理令牌。
  // 列表过滤之外，每个工具执行前都用同一策略复核，避免绕过 tools/list 直接调用。
  return tools
    .filter(tool => !mcpScopeDenial(scope, tool.name, undefined, appOperations))
    .map(tool => ({
      ...tool,
      execute(input, signal) {
        const requestSignal = AbortSignal.any([signal, authorizationSignal]);
        requestSignal.throwIfAborted();
        const denial = mcpScopeDenial(scope, tool.name, input, appOperations);
        if (denial) throw new Error(denial);
        return tool.execute(input, requestSignal);
      },
    }));
}
