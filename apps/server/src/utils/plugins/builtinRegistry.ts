/** 当前发行包内置插件名，供启动隔离与 Agent 装配判断「用户残留」vs「内置损坏」。 */

let builtinTools = new Set<string>();
let builtinNodes = new Set<string>();
let builtinExts = new Set<string>();

export function setBuiltinPluginNames(plugins: { tool?: Iterable<string>; node?: Iterable<string>; ext?: Iterable<string> }) {
  builtinTools = new Set(plugins.tool ?? []);
  builtinNodes = new Set(plugins.node ?? []);
  builtinExts = new Set(plugins.ext ?? []);
}

export function isBuiltinToolName(name: string) {
  return builtinTools.has(name);
}

export function isBuiltinNodeName(name: string) {
  return builtinNodes.has(name);
}

export function isBuiltinExtName(name: string) {
  return builtinExts.has(name);
}
