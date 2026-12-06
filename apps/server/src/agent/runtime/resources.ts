import { t } from "@/lib/i18n";
import { readFile } from "@easyvideogen/file";
import { join } from "node:path";
import { DefaultResourceLoader, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildSystemPrompt, type MediaModelPreference } from "@/agent/runtime/prompt";
import { loadAgentSkills } from "@/agent/skills";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { isMemoryEnabled, readDocument } from "@/utils/personalization";
import conf, { bumpSettingsRevision } from "@/utils/conf";
import { listMediaProviders } from "@/utils/media/provider";
import { getRuntimePlatform } from "@/lib/platform";
import { getUnavailableAgentTools } from "@/agent/tools";

// ACT: 每次新运行按当前可用模型过滤偏好中的失效项并回写清理；模型列表暂时不可用时原样保留，不丢用户设置。
async function resolveMediaPreference(settings: Record<string, unknown>) {
  const preference = settings.mediaModelPreference as MediaModelPreference | undefined;
  if (!preference) return undefined;
  const providers = await listMediaProviders().catch(() => null);
  if (!providers) return preference;
  // ACT: 任一供应商文件解析失败时其模型列表不完整，视同列表暂不可用，原样保留偏好不做清理回写。
  if (providers.some(provider => provider.loadError)) return preference;
  const available = new Set(providers.flatMap(provider => provider.models
    .filter(model => model.type === "image" || model.type === "video" || model.type === "audio")
    .map(model => `${provider.id}/${model.id}`)));
  const cleaned: MediaModelPreference = {};
  let removed = false;
  for (const type of ["image", "video", "audio"] as const) {
    const selected = preference[type];
    if (!selected) continue;
    if (available.has(`${selected.providerId}/${selected.modelId}`)) cleaned[type] = selected;
    else removed = true;
  }
  if (removed) {
    const next = { ...settings };
    if (Object.keys(cleaned).length) next.mediaModelPreference = cleaned;
    else delete next.mediaModelPreference;
    conf.set("settings", next);
    bumpSettingsRevision();
  }
  return Object.keys(cleaned).length ? cleaned : undefined;
}

export async function createAgentResources(cwd: string, tools: ToolDefinition[], settings = SettingsManager.inMemory(), instructions = "", canvasNotice = "", workspaceSummary = "") {
  const storedSettings = conf.get("settings", {});
  const savedPrompt = storedSettings.agentSystemPrompt;
  const systemPrompt = typeof savedPrompt === "string" ? savedPrompt : undefined;
  const mediaModelPreference = await resolveMediaPreference(storedSettings);
  const agentDir = join(cwd, ".agent");
  const { path: agentsPath } = await resolveWorkspacePath(cwd, "AGENTS.md");
  const agentsContent = await readFile(agentsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw new Error(t`读取工作区 AGENTS.md 失败：${error.message}`, { cause: error });
  });
  const [globalAgents, memory] = await Promise.all([readDocument("agents"), isMemoryEnabled() ? readDocument("memory") : { content: "" }]);
  const skills = loadAgentSkills(cwd);
  const sdkSkills = tools.some(tool => tool.name === "skillOperator")
    ? { ...skills, skills: skills.skills.map(skill => ({ ...skill, disableModelInvocation: true })) }
    : skills;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    // ACT: 仅自动载入工作区根目录的 AGENTS.md，关闭 SDK 向父目录和其他指令文件的自动扫描。
    noContextFiles: true,
    agentsFilesOverride: () => ({ agentsFiles: agentsContent.trim() ? [{ path: agentsPath, content: agentsContent.replace(/^\uFEFF/, "") }] : [] }),
    // ACT: 技能正文按需读取；每个会话独立创建 loader，避免 SDK 的会话绑定互相覆盖。
    skillsOverride: () => sdkSkills,
    systemPrompt: "",
    systemPromptOverride: () => [buildSystemPrompt({ systemPrompt, tools, skills: skills.skills, platform: getRuntimePlatform().os, mediaModelPreference, unavailableTools: getUnavailableAgentTools(tools), canvasNotice, workspaceSummary }), instructions].filter(Boolean).join("\n\n"),
    appendSystemPrompt: [
      globalAgents.content.trim() ? `## 全局协作规范（AGENTS.md）\n${globalAgents.content}` : "",
      memory.content.trim() ? `## 全局长期记忆\n以下是跨对话保存的偏好与事实，使用前核对适用项目，以用户本轮要求为准。\n<global_memory>\n${memory.content}\n</global_memory>` : "",
    ].filter(Boolean),
  });
  await resourceLoader.reload();
  return { agentDir, settingsManager: settings, resourceLoader };
}
