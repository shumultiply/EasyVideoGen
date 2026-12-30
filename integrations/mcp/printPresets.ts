/**
 * 把 integrations/mcp/presets.json 展开成本机可导入的 MCP 配置。
 *
 * 用法：
 *   bun integrations/mcp/printPresets.ts                 # 输出全部预设
 *   bun integrations/mcp/printPresets.ts fcpMcpServer    # 只输出一个
 *   bun integrations/mcp/printPresets.ts --workspace /path/to/project
 *
 * 输出可直接粘贴到 MCP 设置导入框，或在设置页导入 JSON。
 * 需要外部依赖的预设默认 enabled=false，装好后再手动启用。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");
const args = process.argv.slice(2);
const workspaceFlag = args.indexOf("--workspace");
const rawWorkspace = workspaceFlag >= 0 ? args[workspaceFlag + 1] : undefined;
if (workspaceFlag >= 0 && !rawWorkspace) throw new Error("--workspace 后必须提供工作区绝对路径");
const workspace = rawWorkspace ? resolve(rawWorkspace) : repoRoot;
const names = args.filter((arg, index) => (workspaceFlag < 0 || (index !== workspaceFlag && index !== workspaceFlag + 1)) && !arg.startsWith("--"));

type Preset = {
  name: string;
  transport: "stdio";
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  enabled: boolean;
  license: string;
  upstream: string;
  vendored?: string | null;
  requires?: string[];
  note?: string;
};

const catalog = JSON.parse(readFileSync(join(import.meta.dir, "presets.json"), "utf8")) as { servers: Preset[] };
const selected = names.length ? catalog.servers.filter(server => names.includes(server.name)) : catalog.servers;
if (names.length && selected.length !== names.length) throw new Error(`找不到预设：${names.filter(name => !catalog.servers.some(server => server.name === name)).join("、")}`);

function replace(value: string) {
  return value.replaceAll("{{repoRoot}}", repoRoot).replaceAll("{{home}}", homedir()).replaceAll("{{workspace}}", workspace);
}

if (!rawWorkspace && selected.some(server => JSON.stringify(server).includes("{{workspace}}"))) {
  throw new Error("当前预设需要应用工作区路径，请追加 --workspace <工作区绝对路径>；不要用仓库根冒充工作区");
}
const mcpServers = Object.fromEntries(selected.map(server => {
  const entry: Record<string, unknown> = {
    transport: server.transport,
    ...(server.command ? { command: replace(server.command) } : {}),
    ...(server.args ? { args: server.args.map(replace) } : {}),
    ...(server.cwd ? { cwd: replace(server.cwd) } : {}),
    ...(server.env ? { env: Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, replace(value)])) } : {}),
    enabled: server.enabled,
    name: server.name,
  };
  return [server.name, entry];
}));
console.log(JSON.stringify({ mcpServers }, null, 2));
