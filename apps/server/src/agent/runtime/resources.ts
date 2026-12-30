import { t } from "@/lib/i18n";
import { readFile } from "@easyvideogen/file";
import { join } from "node:path";
import { DefaultResourceLoader, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildSystemPrompt, defaultSystemPrompt, projectDirectorTools, type MediaModelPreference } from "@/agent/runtime/prompt";
import { loadAgentSkills } from "@/agent/skills";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { canvasAgentsRelativePath, canvasProjectMemoryRelativePath, isMemoryEnabled, readDocument, readMemoryForPrompt, readProjectMemory, workspaceAgentsMarker, workspaceMemoryMarker } from "@/utils/personalization";
import conf, { bumpSettingsRevision } from "@/utils/conf";
import { listMediaProviders } from "@/utils/media/provider";
import { getRuntimePlatform } from "@/lib/platform";
import { getUnavailableAgentTools } from "@/agent/tools";
import type { VideoSettings } from "@easyvideogen/node-shared/videoSettings";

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

export async function createAgentResources(cwd: string, tools: ToolDefinition[], settings = SettingsManager.inMemory(), instructions = "", canvasNotice = "", workspaceSummary = "", videoSettings?: VideoSettings, canvasPath?: string) {
  const storedSettings = conf.get("settings", {});
  const savedPrompt = storedSettings.agentSystemPrompt;
  // ACT: 旧版自定义提示词可能缺少当前工具/流程占位符，直接替换基础模板会丢掉新规则；缺占位符时降级为附加说明。
  const customPrompt = typeof savedPrompt === "string" && savedPrompt.trim() ? savedPrompt.replace(/^\uFEFF/, "") : undefined;
  // ACT: 占位符覆盖当前模板的工具/流程/画布/导演/媒体偏好全部注入点；缺任一都说明是旧模板或删减模板，不能直接当完整模板用。
  const requiredPromptMarkers = ["{{tools}}", "{{guidelines}}", "{{environment}}", "{{workflowBoundary}}", "{{workspaceSummary}}", "{{canvasNotice}}", "{{directorDiscovery}}", "{{mediaPreference}}", "{{#skills}}", "{{#directorTools}}"];
  const missingPromptMarkers = customPrompt ? requiredPromptMarkers.filter(marker => !customPrompt.includes(marker)) : [];
  const customPromptUsable = Boolean(customPrompt && !missingPromptMarkers.length);
  const defaultPromptComma = defaultSystemPrompt.indexOf("，");
  const defaultPromptLead = defaultSystemPrompt.slice(0, defaultPromptComma > 0 ? defaultPromptComma + 1 : 24);
  const customPromptLooksLegacyDefault = Boolean(customPrompt && customPrompt.startsWith(defaultPromptLead));
  const systemPrompt = customPromptUsable ? customPrompt : undefined;
  // ACT: 缺占位符/旧模板一律不能静默整份替换默认模板：旧模板（阻止生效，用当前默认模板）与缺占位符模板（安全合并为附加说明）都要说明。
  const customPromptSupplement = customPrompt && !customPromptUsable && !customPromptLooksLegacyDefault ? customPrompt : "";
  const promptCompatibility: { kind: "legacyDefault" | "missingMarkers"; message: string } | undefined = customPrompt && !customPromptUsable
    ? (customPromptLooksLegacyDefault
      ? {
        kind: "legacyDefault",
        message: "检测到已保存的旧版系统提示词缺少当前占位符，本次已使用当前默认模板（原内容仍保留在设置中，未被删除）。请在设置中重新保存系统提示词。",
      }
      : {
        kind: "missingMarkers",
        message: `已保存的自定义系统提示词缺少当前占位符（${missingPromptMarkers.join("、")}），本次未整份替换默认模板；原内容已作为附加说明安全合并在默认模板之后。请在设置中更新提示词。`,
      })
    : undefined;
  const customPromptCompatNote = promptCompatibility
    ? (promptCompatibility.kind === "legacyDefault"
      ? "检测到已保存的旧版系统提示词缺少当前工具与流程占位符，已改用当前默认模板；原内容仍保留在设置中。若用户询问，可说明可在设置中重新保存系统提示词。"
      : `已保存的自定义系统提示词缺少当前占位符（${missingPromptMarkers.join("、")}），已作为附加说明附在当前默认模板之后；建议用户在设置中重新保存提示词。`)
    : "";
  const mediaModelPreference = await resolveMediaPreference(storedSettings);
  const agentDir = join(cwd, ".agent");
  // 工作区可以没有 AGENTS.md；缺失按空内容处理。
  const { path: agentsPath } = await resolveWorkspacePath(cwd, "AGENTS.md", true);
  const agentsContent = await readFile(agentsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw new Error(t`读取工作区 AGENTS.md 失败：${error.message}`, { cause: error });
  });
  // ACT: 画布会话只加载画布专属 AGENTS；工作区根 AGENTS 只有显式 workspace marker 才共享，避免旧文件里的其他画布事实串入。
  let canvasAgentsPath: string | undefined;
  let canvasAgentsContent = "";
  if (canvasPath) {
    const resolved = await resolveWorkspacePath(cwd, canvasAgentsRelativePath(canvasPath), true);
    canvasAgentsPath = resolved.path;
    canvasAgentsContent = await readFile(canvasAgentsPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw new Error(t`读取画布 AGENTS.md 失败：${error.message}`, { cause: error });
    });
  }
  const workspaceAgentsShared = agentsContent.includes(workspaceAgentsMarker);
  const effectiveAgents: { path: string; content: string }[] = [];
  if (canvasPath) {
    if (canvasAgentsContent.trim()) effectiveAgents.push({ path: canvasAgentsPath!, content: canvasAgentsContent.replace(/^\uFEFF/, "") });
    if (workspaceAgentsShared && agentsContent.trim()) effectiveAgents.push({ path: agentsPath, content: agentsContent.replace(workspaceAgentsMarker, "").replace(/^\uFEFF/, "") });
  } else if (agentsContent.trim()) {
    effectiveAgents.push({ path: agentsPath, content: agentsContent.replace(/^\uFEFF/, "") });
  }
  const legacyWorkspaceAgentsPresent = Boolean(canvasPath && !workspaceAgentsShared && agentsContent.trim());
  const memoryEnabled = isMemoryEnabled();
  const emptyMemory = { content: "", revision: "", truncated: false };
  const [globalAgents, globalMemory, projectMemory, workspaceMemory] = await Promise.all([
    readDocument("agents"),
    memoryEnabled ? readMemoryForPrompt() : Promise.resolve({ content: "", legacy: false as const, chars: 0 }),
    memoryEnabled
      ? readProjectMemory(cwd, canvasPath).catch(error => {
        console.warn("[agent] 读取项目记忆失败，已跳过本轮注入：", error);
        return { content: "", revision: "", truncated: false, failed: true };
      })
      : Promise.resolve(emptyMemory),
    canvasPath && memoryEnabled
      ? readProjectMemory(cwd).catch(() => emptyMemory)
      : Promise.resolve(emptyMemory),
  ]);
  // ACT: 画布会话不加载旧版工作区级记忆；只有显式 workspace marker 才共享，其余提示用户迁移，防止画布 A 事实进入画布 B。
  const workspaceMemoryBody = workspaceMemory.content.replace(/^\uFEFF/, "");
  const workspaceMemoryShared = Boolean(canvasPath && workspaceMemoryBody.trim() && workspaceMemoryBody.trimStart().startsWith(workspaceMemoryMarker));
  const sharedWorkspaceMemory = workspaceMemoryShared ? workspaceMemoryBody.trimStart().slice(workspaceMemoryMarker.length).trim() : "";
  const legacyWorkspaceMemoryChars = canvasPath && workspaceMemoryBody.trim() && !workspaceMemoryShared ? workspaceMemoryBody.length : undefined;
  const skills = loadAgentSkills(cwd);
  // ACT: 按本轮真实工具集合决定是否投影导演读/写提示，不再对 nodeTools/getNodeTools 两个工具取或。
  const directorTooling = projectDirectorTools(tools);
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
    agentsFilesOverride: () => ({ agentsFiles: effectiveAgents }),
    // ACT: 技能正文按需读取；每个会话独立创建 loader，避免 SDK 的会话绑定互相覆盖。
    skillsOverride: () => sdkSkills,
    systemPrompt: "",
    systemPromptOverride: () => [
      buildSystemPrompt({ systemPrompt, tools, skills: skills.skills, platform: getRuntimePlatform().os, mediaModelPreference, unavailableTools: getUnavailableAgentTools(tools), canvasNotice, workspaceSummary, directorTools: directorTooling.hasAny, videoSettings }),
      customPromptSupplement.trim()
        ? `## 用户附加指令（历史自定义提示词）\n以下内容只作补充说明；与当前系统规则、工具权限或安全边界冲突时，以当前系统规则为准。\n<custom_instructions>\n${customPromptSupplement}\n</custom_instructions>`
        : "",
      customPromptCompatNote ? `## 系统提示词兼容性\n${customPromptCompatNote}` : "",
      instructions,
    ].filter(Boolean).join("\n\n"),
    appendSystemPrompt: [
      globalAgents.content.trim() ? `## 全局协作规范（AGENTS.md）\n${globalAgents.content}` : "",
      globalMemory.content.trim() ? `## 全局长期记忆\n只包含用户确认过的跨项目稳定偏好；当前项目的剧本、人物、服装、场景和制作要求不在其中，以项目记忆和用户本轮要求为准。\n<global_memory>\n${globalMemory.content}\n</global_memory>` : "",
      globalMemory.legacy
        ? `## 全局记忆状态\n检测到旧版未分类全局记忆（${globalMemory.chars} 字符）；为避免历史项目事实跨工作区注入，本轮未自动加载，原始内容仍保留在设置中。只有用户明确要求沿用历史记忆时，才用 memory 工具以 scope=global 读取并请用户确认，再按 project/global 重新保存归类。`
        : "",
      projectMemory.content.trim()
        ? (canvasPath
          ? `## 当前画布项目记忆\n以下内容仅适用于当前画布，不注入其他画布或项目；与用户本轮要求冲突时以用户本轮要求为准。\n<canvas_memory>\n${projectMemory.content}\n</canvas_memory>`
          : `## 当前项目记忆\n以下内容仅适用于当前工作区，不跨项目复用；与用户本轮要求冲突时以用户本轮要求为准。\n<project_memory>\n${projectMemory.content}\n</project_memory>`)
        : "",
      sharedWorkspaceMemory
        ? `## 工作区级项目记忆（已显式声明共享）\n以下内容由用户在工作区级记忆中显式标记为所有画布共享；与用户本轮要求冲突时以用户本轮要求为准。\n<workspace_memory>\n${sharedWorkspaceMemory}\n</workspace_memory>`
        : "",
      legacyWorkspaceMemoryChars !== undefined
        ? `## 项目记忆状态\n检测到旧版工作区级项目记忆（${legacyWorkspaceMemoryChars} 字符）未自动载入当前画布：旧文件可能只属于其他画布，不能当作当前画布事实或要求。如为当前画布记忆，请用 memory 工具（scope=project）重新保存到当前画布专属记忆（${canvasProjectMemoryRelativePath(canvasPath!)}）；如为所有画布共享的通用规范，请在旧文件首行加入 ${workspaceMemoryMarker} 后再使用。`
        : "",
      legacyWorkspaceAgentsPresent
        ? `## AGENTS 状态\n检测到工作区根目录 AGENTS.md 未自动载入当前画布：旧文件可能只包含其他画布的镜头/角色等事实，不能套用到当前画布。当前画布专属规范请写入画布专属 AGENTS 文件（${canvasAgentsRelativePath(canvasPath!)}）；如确为所有画布共享的通用规范，请在旧文件首行加入 ${workspaceAgentsMarker}。`
        : "",
      projectMemory.truncated ? "## 项目记忆状态\n项目记忆超过长度上限，本轮只载入前 20000 字符；其余内容仍在工作区文件中。" : "",
      "failed" in projectMemory && projectMemory.failed ? "## 项目记忆状态\n项目记忆读取失败，本轮未加载；不要据此推断项目事实。" : "",
    ].filter(Boolean),
  });
  await resourceLoader.reload();
  return { agentDir, settingsManager: settings, resourceLoader, ...(promptCompatibility ? { promptCompatibility } : {}) };
}
