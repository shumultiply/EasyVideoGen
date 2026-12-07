import axios from "axios";
import type { PluginType } from "./types";

export type PluginImportSource = "file" | "ai";

const requestHeaders = { "x-easyvideogen-workspace": "1" };
const pluginPaths: Record<PluginType, string> = { node: "nodes", skill: "skills", tool: "tools", ext: "ext", agent: "agents" };

function errorMessage(error: unknown, fallback: string) {
  if (axios.isAxiosError(error)) return typeof error.response?.data?.message === "string" ? error.response.data.message : fallback;
  return error instanceof Error ? error.message : fallback;
}

// ACT: 导入后强制禁用并记录来源；任一步失败都返回原因，由调用方提示用户，但已安装的插件不回滚。
export async function applyImportPolicy(type: PluginType, name: string, source: PluginImportSource) {
  let disableError = "";
  let provenanceError = "";
  try {
    const { data } = await axios.put(`/api/${pluginPaths[type]}/setEnabled`, { name, enabled: false }, { headers: requestHeaders });
    if (data.code !== 200) throw new Error(data.message || "禁用插件失败");
  } catch (error) {
    disableError = errorMessage(error, "禁用插件失败，请重试");
  }
  try {
    const { data } = await axios.put(
      "/api/settings/pluginProvenance",
      { type, identifier: name, name, source },
      { headers: requestHeaders }
    );
    if (data.code !== 200) throw new Error(data.message || "记录插件来源失败");
  } catch (error) {
    provenanceError = errorMessage(error, "记录插件来源失败，请重试");
  }
  return { disableError, provenanceError };
}

export function importPolicyMessage({ disableError, provenanceError }: { disableError: string; provenanceError: string }) {
  if (disableError) return { type: "error" as const, text: `插件已安装，但自动禁用失败：${disableError}；请在已安装列表手动关闭` };
  if (provenanceError) return { type: "warning" as const, text: "已安装并默认禁用，但来源记录失败，请在已安装列表手动核对" };
  return { type: "success" as const, text: "已安装并默认禁用，请在已安装列表预览内容后手动启用" };
}
