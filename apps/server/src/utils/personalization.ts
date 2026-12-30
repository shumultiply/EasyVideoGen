import { t, translateMessage } from "@/lib/i18n";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "@easyvideogen/file";
import { dirname, join } from "node:path";
import conf from "@/utils/conf";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";

export type PersonalizationDocument = "memory" | "agents";

const documents = { memory: "memories/memory.md", agents: "AGENTS.md" };
const labels = { memory: "全局记忆", agents: "全局 AGENTS.md" };
export const maxDocumentLength = 20000;
/** 旧版全局记忆没有作用域标记；只有显式保存过的全局记忆才自动注入，避免历史项目事实跨工作区泄漏。 */
export const memoryGlobalMarker = "<!-- easyvideogen:memory:global:v1 -->";
/** 工作区级项目记忆/AGENTS 只有用户显式写入该标记才在所有画布共享；旧文件默认不跨画布注入。 */
export const workspaceMemoryMarker = "<!-- easyvideogen:memory:workspace:v1 -->";
export const workspaceAgentsMarker = "<!-- easyvideogen:agents:workspace:v1 -->";
const projectMemoryRelativePath = ".agent/memory.md";

/**
 * 画布专属记忆/AGENTS 文件按画布路径稳定定位；画布会话不再回落注入旧版工作区级
 * `.agent/memory.md` 与根目录 `AGENTS.md`（仅显式 workspace marker 才共享），避免跨画布污染。
 */
export function canvasScopeKey(canvasPath: string) {
  const normalized = canvasPath.replaceAll("\\", "/").replace(/^\.?\//, "").trim();
  const base = (normalized.split("/").pop() ?? "canvas").replace(/\.json$/i, "").replace(/[^\w\u4e00-\u9fff-]+/g, "-").slice(0, 32) || "canvas";
  return `${base}-${createHash("sha256").update(normalized).digest("hex").slice(0, 10)}`;
}

export function canvasProjectMemoryRelativePath(canvasPath: string) {
  return `.agent/canvas/${canvasScopeKey(canvasPath)}/memory.md`;
}

export function canvasAgentsRelativePath(canvasPath: string) {
  return `.agent/canvas/${canvasScopeKey(canvasPath)}/AGENTS.md`;
}

/**
 * 全局记忆只保存用户明确要求跨项目长期保留的稳定偏好。
 * 这里按用户原话识别授权：只有真实用户本轮的消息才计入，模型/子 Agent 不能自行声明。
 */
export function isGlobalMemoryAuthorizedByUser(text: string) {
  const value = text.trim();
  if (!value) return false;
  if (/(?:不要|不用|不需要|别|禁止|取消|忘记|删掉|删除|清除)[^。；，,\n]{0,10}?(?:全局|跨项目|长期记忆|长期保留|记住|保存|写入)/.test(value)) return false;
  const crossProject = /(?:所有|全部|任何|每个|各个?|其它|其他)\s*(?:项目|作品|视频|创作)|跨项目|全局记忆|全局偏好|全局长期|通用偏好|长期偏好|长期记忆|个人偏好|我的偏好|永久(?:记住|保留)|长期(?:记住|保留)|记住我的(?:偏好|习惯|要求)/.test(value);
  const generalFuture = /以后(?:都|也|一直|每次|默认)|今后(?:都|也|一直|每次|默认)|往后(?:都|也|一直|每次)|一直(?:都|也)?\s*(?:用|保持|要)|每次(?:都|也)?\s*(?:用|保持|要|默认)/.test(value);
  if (!crossProject && !generalFuture) return false;
  // ACT: “以后每次都用参考图 B/所有镜头都…”是当前项目制作要求，不是跨项目稳定偏好；没有明确跨项目措辞时不能授权写 global。
  if (!crossProject && /(?:参考图|图\s*[A-Za-z0-9]|镜头|分镜|锚点|素材|成片|时间轴|剧本|主角|人物|服装|场景|道具)/.test(value)) return false;
  return true;
}

const globalCrossProjectPattern = /(?:所有|全部|任何|每个|各个?|其它|其他)\s*(?:项目|作品|视频|创作)|跨项目|全局记忆|全局偏好|全局长期|通用偏好|长期偏好|长期记忆|个人偏好|我的偏好|永久(?:记住|保留)|长期(?:记住|保留)|记住我的(?:偏好|习惯|要求)/;
const globalGeneralFuturePattern = /以后(?:都|也|一直|每次|默认)|今后(?:都|也|一直|每次|默认)|往后(?:都|也|一直|每次)|一直(?:都|也)?\s*(?:用|保持|要)|每次(?:都|也)?\s*(?:用|保持|要|默认)/;
const globalProjectTermPattern = /(?:参考图|图\s*[A-Za-z0-9]|镜头|分镜|锚点|素材|成片|时间轴|剧本|主角|人物|服装|场景|道具)/;

function globalPreferencePartIsAuthorized(value: string) {
  const part = value.trim();
  if (!part) return false;
  if (/(?:不要|不用|不需要|别|禁止|取消|忘记|删掉|删除|清除)[^。；，,\n]{0,10}?(?:全局|跨项目|长期记忆|长期保留|记住|保存|写入)/.test(part)) return false;
  const crossProject = globalCrossProjectPattern.test(part);
  const generalFuture = globalGeneralFuturePattern.test(part);
  if (!crossProject && !generalFuture) return false;
  if (!crossProject && globalProjectTermPattern.test(part)) return false;
  return true;
}

/**
 * 从用户原话中只截取明确带“跨项目/所有项目/以后都…”范围的偏好分句。
 * 同一消息里夹带的“这次字幕改成白色 / BGM换成钢琴 / 镜头3改成夜景”没有跨项目范围，
 * 不能因为消息别的分句有授权就一起写进全局记忆。
 */
export function globalMemoryAuthorizationSource(text: string) {
  const parts = text
    .split(/[。！？!?；;\n]+|(?=另外|此外|同时(?:这次|本次|当前))|(?<=[，,])\s*(?=这次|本次|当前)/)
    .map(item => item.trim())
    .filter(Boolean);
  return parts.filter(globalPreferencePartIsAuthorized).join("\n");
}

export type GlobalMemoryContentIssue = {
  reasons: string[];
};

const projectFactPatterns: Array<{ label: string; pattern: RegExp }> = [
  { label: "具体项目名称", pattern: /《[^》]{1,80}》/ },
  { label: "当前项目/制作指代", pattern: /(?:当前|本次|这个|该|本)(?:项目|制作|镜头|画布|素材|成片|时间轴|剧本|分镜|任务|批次)/ },
  { label: "镜头编号", pattern: /(?:第\s*[一二三四五六七八九十\d]+\s*(?:镜头|集|场|幕|版)|镜头\s*[#第]?\s*[一二三四五六七八九十\d]+|shot[\s_#-]*\d+)/i },
  { label: "项目/制作标识", pattern: /(?:制作|项目|任务|批次|订单|素材槽|槽位|步骤|检查点)\s*(?:ID|Id|id|编号|[#：:]?\s*[A-Za-z0-9][A-Za-z0-9_-]{2,})/ },
  { label: "内部标识", pattern: /\b(?:productionId|sessionFile|taskId|assetId|projectId|canvasPath|outputPath)\b/i },
  { label: "制作进度/状态", pattern: /(?:已采用|已选定|已生成|已导出|已交付|已提交|待对账|待审|当前进度|制作到|进行到|已经做到|做到第|已完成第)/ },
  { label: "具体制作素材", pattern: /(?:角色锚点|身份锚点|锚点|素材槽|候选版本|时间轴|成片|导出文件)\s*[vV#]?\s*\d*/ },
  { label: "工作区路径", pattern: /(?:assets|canvas|\.agent|output|exports)\/[^\s，。；]+/ },
  { label: "具体人物/服装设定", pattern: /(?:主角|人物|角色|服装|场景|道具)[^。；\n]{0,8}(?:穿|叫|名叫|设定为|锚点)/ },
  { label: "具体参考图编号", pattern: /(?:参考图|图片|图)\s*[A-Za-z0-9](?![A-Za-z0-9])/ },
  { label: "具体画面/音频参数", pattern: /(?:字幕|配音|旁白|BGM|背景音乐|配乐|音效|时长|画面|标题|转场|滤镜)\s*(?:改成|换成|改为|用|控制在|调成|调为|设为|设置为)/i },
  { label: "具体人物姓名", pattern: /(?:主角|人物|角色)[^。；\n]{0,6}(?:叫|名叫|名字是)[^，。；\n]{1,12}/ },
];

/**
 * 程序级内容校验：当前项目的制作事实、镜头、人物/服装设定、路径与状态不得写入全局记忆。
 * ACT: 返回命中的原因标签；设置页的用户手动保存不走这里，Agent 的 memory 工具必须校验。
 */
export function globalMemoryContentIssue(content: string): GlobalMemoryContentIssue | undefined {
  const reasons: string[] = [];
  for (const { label, pattern } of projectFactPatterns) {
    if (pattern.test(content) && !reasons.includes(label)) reasons.push(label);
  }
  return reasons.length ? { reasons } : undefined;
}

function normalizedGroundingText(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[\s，。；：、,.!?！？"'“”‘’《》<>()（）\-*#`]/g, "");
}

function groundingLine(line: string) {
  return line
    .replace(/^\s*#{1,6}\s*/, "")
    .replace(/^\s*[-*•]\s*/, "")
    .replace(/^(?:用户|跨项目|全局)?(?:长期)?(?:偏好|习惯|记忆|要求|规则|设置)[：:]\s*/, "")
    .trim();
}

/**
 * 程序级依据校验：用户授权的是当前原话说过的稳定偏好，不是模型可以自行扩写的项目事实。
 * 允许保留全局记忆里已有的旧条目；本轮新增/改写的内容必须能在授权原话中找到直接表述（或高重合）。
 */
export function globalMemoryGroundingIssue(content: string, userText: string, existingContent = ""): string | undefined {
  if (!content.trim()) return undefined;
  // 直接调用 grounding 时也只认带跨项目范围的分句，不能拿整条混合消息给未授权的项目分句背书。
  const authorized = normalizedGroundingText(groundingLine(globalMemoryAuthorizationSource(userText) || userText));
  const existing = new Set(existingContent.split(/\r?\n/).map(line => normalizedGroundingText(groundingLine(line))).filter(Boolean));
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    // ACT: Markdown 标题/列表行同样承载记忆内容；不能跳过 # 标题（否则可把项目事实藏进标题绕过 grounding）。
    if (!trimmed) continue;
    const line = groundingLine(trimmed);
    const normalized = normalizedGroundingText(line);
    if (!normalized || existing.has(normalized)) continue;
    if (authorized.includes(normalized)) continue;
    // 把授权原话后面/中间夹带未授权内容（哪怕只是加一个“红衣”）也拆成小句逐段核对，不能整行包含就放行。
    const clauses = line.split(/[，,。；;、\n]+/).map(item => normalizedGroundingText(item)).filter(Boolean);
    if (clauses.length && clauses.every(clause => existing.has(clause) || authorized.includes(clause))) continue;
    return `全局记忆新增内容不是用户本轮明确表达的跨项目偏好：${line.slice(0, 100)}${line.length > 100 ? "…" : ""}；请只按用户原话保存稳定偏好，项目人物/服装/镜头/风格等事实请写入项目记忆`;
  }
  return undefined;
}

function normalizeMemoryBody(content: string) {
  const body = content.replace(/^\uFEFF/, "");
  return body.startsWith(memoryGlobalMarker) ? body.slice(memoryGlobalMarker.length).replace(/^\r?\n/, "") : body;
}

function storedMemoryContent(content: string) {
  const body = normalizeMemoryBody(content);
  return body.trim() ? `${memoryGlobalMarker}\n${body}` : "";
}

function hashContent(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

function projectMemoryError(action: "read" | "save", cause: unknown) {
  const err = cause as NodeJS.ErrnoException & { status?: number };
  const message = translateMessage(err?.message ?? String(cause));
  return Object.assign(new Error(action === "read" ? `读取项目记忆失败：${message}` : `保存项目记忆失败：${message}`, { cause }), { status: err?.status, code: err?.code });
}

async function projectMemoryPath(cwd: string, canvasPath?: string) {
  const relative = canvasPath ? canvasProjectMemoryRelativePath(canvasPath) : projectMemoryRelativePath;
  const { path } = await resolveWorkspacePath(await realpath(cwd), relative, true);
  return path;
}

export function isMemoryEnabled() {
  const value = conf.get("settings", {}).personalization;
  return !value || typeof value !== "object" || Array.isArray(value) || (value as Record<string, unknown>).memoryEnabled !== false;
}

function result(content: string) {
  return { content, revision: createHash("sha256").update(content).digest("hex") };
}

async function documentPath(document: PersonalizationDocument) {
  if (!Object.hasOwn(documents, document)) throw Object.assign(new Error("文档类型无效"), { status: 400 });
  const directory = dirname(conf.path);
  await mkdir(directory, { recursive: true });
  const directories = [directory, ...(document === "memory" ? [join(directory, "memories")] : [])];
  for (const path of directories) {
    const info = await lstat(path).catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return null; throw err; });
    if (info?.isSymbolicLink()) throw Object.assign(new Error("不能通过符号链接访问文档"), { status: 403 });
    if (info && !info.isDirectory()) throw Object.assign(new Error("文档所在路径不是目录"), { status: 400 });
  }
  return (await resolveWorkspacePath(await realpath(directory), documents[document], true)).path;
}

async function readContent(path: string) {
  const info = await lstat(path).catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return null; throw err; });
  if (!info) return "";
  if (info.isSymbolicLink()) throw Object.assign(new Error("不能通过符号链接访问文档"), { status: 403 });
  if (!info.isFile()) throw Object.assign(new Error("文档必须是普通文件"), { status: 400 });
  if (info.size > maxDocumentLength * 3 + 3) throw Object.assign(new Error(t`文档不能超过 ${maxDocumentLength} 个字符`), { status: 413 });
  const content = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
  if (content.length > maxDocumentLength) throw Object.assign(new Error(t`文档不能超过 ${maxDocumentLength} 个字符`), { status: 413 });
  return content;
}

function documentError(action: "read" | "save", document: PersonalizationDocument, cause: unknown) {
  const err = cause as NodeJS.ErrnoException & { status?: number };
  const label = translateMessage(labels[document] ?? "文档");
  const message = translateMessage(err?.message ?? String(cause));
  return Object.assign(new Error(action === "read" ? t`读取${label}失败：${message}` : t`保存${label}失败：${message}`, { cause }), { status: err?.status, code: err?.code });
}

export async function readDocument(document: PersonalizationDocument) {
  try {
    const raw = await readContent(await documentPath(document));
    if (document === "memory") {
      const marked = raw.startsWith(memoryGlobalMarker);
      const content = marked ? normalizeMemoryBody(raw) : raw;
      // ACT: 旧版未分类记忆保留原文和 revision 供用户在设置中确认；保存后自动写入全局作用域标记。
      return {
        content,
        revision: hashContent(raw),
        ...(!marked && raw.trim() ? { legacy: true as const } : {}),
      };
    }
    return result(raw);
  } catch (err) { throw documentError("read", document, err); }
}

export async function saveDocument(document: PersonalizationDocument, content: string, revision: string) {
  try {
    content = content.replace(/^\uFEFF/, "");
    if (document === "memory") content = normalizeMemoryBody(content);
    if (content.length > maxDocumentLength) throw Object.assign(new Error(t`文档不能超过 ${maxDocumentLength} 个字符`), { status: 413 });
    const path = await documentPath(document);
    const release = lockWorkspaceFiles([path]);
    try {
      const raw = await readContent(path);
      if (revision !== hashContent(raw)) throw Object.assign(new Error("文档已被其他操作更新，请重新加载后再保存，避免覆盖最新内容"), { status: 409 });
      const stored = document === "memory" ? storedMemoryContent(content) : content;
      await mkdir(dirname(path), { recursive: true });
      await writeWorkspaceFile(path, stored);
      return document === "memory" ? { content: normalizeMemoryBody(stored), revision: hashContent(stored) } : result(stored);
    } finally { release(); }
  } catch (err) { throw documentError("save", document, err); }
}

/**
 * 自动注入用的全局记忆：只有显式保存过的全局记忆才返回内容。
 * 旧版未分类内容仍返回 legacy 标记和字符数，由调用方提示用户确认，不直接进入其他项目的提示词。
 */
export async function readMemoryForPrompt() {
  try {
    const raw = await readContent(await documentPath("memory"));
    if (!raw.trim()) return { content: "", legacy: false as const, chars: 0 };
    const marked = raw.startsWith(memoryGlobalMarker);
    const body = marked ? normalizeMemoryBody(raw) : raw;
    return marked
      ? { content: body, legacy: false as const, chars: body.length }
      : { content: "", legacy: true as const, chars: body.length };
  } catch (err) { throw documentError("read", "memory", err); }
}

/** 项目记忆只存在当前工作区 `.agent/memory.md`，不会跨工作区读取或注入。 */
async function readProjectMemoryFile(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  if (!info) return undefined;
  if (info.isSymbolicLink()) throw Object.assign(new Error("不能通过符号链接访问项目记忆"), { status: 403 });
  if (!info.isFile()) throw Object.assign(new Error("项目记忆必须是普通文件"), { status: 400 });
  if (info.size > maxDocumentLength * 3 + 3) throw Object.assign(new Error(`项目记忆不能超过 ${maxDocumentLength} 个字符`), { status: 413 });
  const raw = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
  return { content: raw.slice(0, maxDocumentLength), revision: hashContent(raw), truncated: raw.length > maxDocumentLength };
}

/**
 * 读取项目记忆。传入 canvasPath 时只读当前画布的专属记忆文件；不回落读取工作区级旧文件，
 * 旧文件是否存在由 resources/memory 工具提示用户迁移（或加 workspace marker 显式共享）。
 */
export async function readProjectMemory(cwd: string, canvasPath?: string) {
  try {
    if (canvasPath) {
      const canvas = await readProjectMemoryFile(await projectMemoryPath(cwd, canvasPath));
      if (canvas) return { ...canvas, scope: "canvas" as const };
      // ACT: 画布会话不回落注入工作区级旧记忆（可能仅属于其他画布）；旧文件是否存在由调用方提示迁移。
      return { content: "", revision: hashContent(""), truncated: false, scope: "canvas" as const };
    }
    const workspace = await readProjectMemoryFile(await projectMemoryPath(cwd));
    return workspace ?? { content: "", revision: hashContent(""), truncated: false };
  } catch (err) { throw projectMemoryError("read", err); }
}

export async function saveProjectMemory(cwd: string, content: string, revision: string, canvasPath?: string) {
  try {
    content = content.replace(/^\uFEFF/, "");
    if (content.length > maxDocumentLength) throw Object.assign(new Error(`项目记忆不能超过 ${maxDocumentLength} 个字符`), { status: 413 });
    const path = await projectMemoryPath(cwd, canvasPath);
    const release = lockWorkspaceFiles([path]);
    try {
      const current = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
      if (revision !== hashContent(current.replace(/^\uFEFF/, ""))) throw Object.assign(new Error("项目记忆已被其他操作更新，请重新加载后再保存，避免覆盖最新内容"), { status: 409 });
      await mkdir(dirname(path), { recursive: true });
      await writeWorkspaceFile(path, content);
      return { content, revision: hashContent(content), ...(canvasPath ? { scope: "canvas" as const } : {}) };
    } finally { release(); }
  } catch (err) { throw projectMemoryError("save", err); }
}
