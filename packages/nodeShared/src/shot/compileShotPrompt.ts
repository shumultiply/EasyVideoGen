import type { ShotIr, ShotIrIssue } from "./shotIr.ts";
import { dialectAdapters } from "./dialects/index.ts";
import type { PromptDialect } from "./dialects/types.ts";
import { adapterOfModel, promptProfileOfAdapter } from "./modelAdapters.ts";

export type { DialectCapabilities, PromptDialect } from "./dialects/types.ts";
export { dialectCapabilities } from "./dialects/index.ts";

/**
 * 三处提示词调用点的供应商方言唯一映射来源。
 * ACT: adapter.prompt 优先；没有 adapter 时才查登记表。未登记模型返回 undefined，
 * 调用方必须拒绝而非回退 generic 继续生成。
 */
export function dialectOfModel(providerId: string | undefined, modelId?: string, mode?: unknown, adapter?: { prompt?: string; revision?: number }): PromptDialect | undefined {
  const resolved = adapter ? { protocol: "", prompt: adapter.prompt ?? "", revision: adapter.revision ?? 0 } : adapterOfModel(providerId, modelId);
  return promptProfileOfAdapter(resolved && resolved.prompt ? resolved : undefined, mode);
}

export type ShotRef =
  | { kind: "text"; text: string; /** 显式编号；缺省按数组下标 +1。 */ number?: number }
  | { kind: "image"; path: string; mimeType?: string; /** 供应商图片槽位（1 基）；仅普通参考图，缺省按普通图片出现顺序。 */ slot?: number; role?: "firstFrame" | "lastFrame"; subjectId?: string }
  | { kind: "video" | "audio"; path: string; mimeType?: string };

export type CompileShotPromptInput = {
  prompt: string;
  refs: ShotRef[];
  /** 生成模式；只用于判断是否注入参考文本，方言差异留给方言适配器。 */
  mode: string | readonly string[];
  dialect: PromptDialect;
  ir?: ShotIr;
  /**
   * 本次提交是否真实存在首帧。缺省时只按 mode + 实际图片引用数保守推断；
   * startFrameOptional 的单图是尾帧，不能进入“静态信息由首帧承接”的删减路径。
   */
  hasStartFrame?: boolean;
  /** 角色 subject 顺序对应的真实 reference_image 槽位（1 基）；未绑定的主体不写 <Subject N>。 */
  subjectImageSlots?: number[];
  model?: { providerId?: string; modelId?: string; duration?: number; ratio?: string };
};

export type CompileShotPromptResult = {
  prompt: string;
  issues: ShotIrIssue[];
  warnings: string[];
};

/** 分镜正文末尾的结构化 JSON 与前面散文同源，注入前整段剥掉，避免同一批细节说两遍。 */
const structuredJsonPattern = /###[ \t]*结构化数据[\s\S]*?```json[\s\S]*?```/g;

/** 正式提示词节点与提交入口共用的标记；只用于识别，不进入最终 Prompt。 */
export const finalPromptMarker = "<!-- easyvideogen:final-prompt -->";

/** 同源元数据格式版本；签名覆盖 adapter 与角色槽位，旧正文缺字段时不再视为可提交同源。 */
export const shotPromptSourceVersion: 2 = 2;

function normalizedParagraph(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 按段落合并正文与补充：已经逐段出现的句子不再整段重说。
 * ACT: 不用整串 includes 判断，避免“计划里恰好含这几个字”就丢掉整段真正的创作补充。
 */
export function mergePromptSections(base: string, supplement: string): { prompt: string; appended: boolean } {
  const sections = base.split(/\n{2,}/).map(part => part.trim()).filter(Boolean);
  const seen = new Set(sections.map(normalizedParagraph));
  const extras = supplement
    .split(/\n{2,}/)
    .map(part => part.trim())
    .filter(part => part && !seen.has(normalizedParagraph(part)));
  return { prompt: [...sections, ...extras].join("\n\n"), appended: extras.length > 0 };
}

export function shotPromptSource(text: string) {
  return text.replace(structuredJsonPattern, "").trim();
}

/** 去掉结构化数据与标记行后的 Prompt 正文；标记本身不参与正文哈希。 */
export function finalPromptBody(text: string) {
  return shotPromptSource(text)
    .split(/\r?\n/)
    .filter(line => line.trim() !== finalPromptMarker)
    .join("\n")
    .trim();
}

/**
 * 提示词正文的规范形式：去掉标记与结构化数据，并把空白折叠为单个空格。
 * ACT: 只比较正文内容，行尾、段落间空行和多余空格不算手工改动。
 */
export function canonicalPromptText(text: string) {
  return finalPromptBody(text).replace(/\s+/g, " ").trim();
}

// ACT: ShotIR 是结构源，哈希必须与对象键顺序无关；数组顺序、数值和字符串内容仍按原值参与。
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const encoder = new TextEncoder();

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** 当前 ShotIR 的规范哈希。 */
export async function hashShotPlan(ir: ShotIr) {
  return sha256(canonicalJson(ir));
}

/** 当前 Prompt 正文的规范哈希；只认正文内容，不认标记与空白差异。 */
export async function hashShotPrompt(text: string) {
  return sha256(canonicalPromptText(text));
}

/** 带首帧的生成模式；这些模式下首帧已经提供外观、环境与光线，编译要跳过重复段落。 */
function hasStartFrame(mode: string | readonly string[]) {
  const modes = typeof mode === "string" ? [mode] : mode;
  return modes.some(value => value === "singleImage" || value === "startEndRequired" || value === "endFrameOptional" || value === "startFrameOptional");
}

/**
 * ACT: 只有真实存在首帧时才允许删减静态信息。
 * 调用方没传 hasStartFrame 时按 mode + 实际图片数保守推断：
 * singleImage/startEndRequired/endFrameOptional 需要至少一张图；startFrameOptional 单图是尾帧，至少两张才算有首帧。
 */
function actualStartFrame(input: CompileShotPromptInput) {
  if (input.hasStartFrame !== undefined) return input.hasStartFrame;
  const modes = typeof input.mode === "string" ? [input.mode] : input.mode;
  const imageCount = input.refs.filter(ref => ref.kind === "image").length;
  if (modes.some(value => value === "startFrameOptional")) return imageCount >= 2;
  return hasStartFrame(modes) && imageCount >= 1;
}

/**
 * 节点按钮与 Agent 工具的唯一编译入口。
 *
 * 规则（与改造前的工具路径逐字一致）：
 * 1. 正文 trim 后放最前；传入 IR 时由对应方言适配器生成为正文；
 * 2. 参考文本按其在引用数组中的位置编号（图片/视频也占号），保持"上游文本 N"与画布连线一致；
 * 3. 剥离结构化 JSON 后按正文去重，只注入首次出现的一条；
 * 4. 段落之间用空行分隔。
 */
export function compileShotPrompt(input: CompileShotPromptInput): CompileShotPromptResult {
  const issues: ShotIrIssue[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const texts: { number: number; text: string }[] = [];
  input.refs.forEach((ref, index) => {
    if (ref.kind !== "text") return;
    const text = shotPromptSource(ref.text);
    if (!text) return;
    if (seen.has(text)) {
      warnings.push(`上游文本 ${ref.number ?? index + 1} 与前面的内容重复，已只注入一次`);
      return;
    }
    seen.add(text);
    texts.push({ number: ref.number ?? index + 1, text });
  });
  if (!input.ir && !input.prompt.trim() && !texts.length) {
    issues.push({ path: "prompt", code: "prompt_empty", message: "提示词为空", severity: "warning" });
  }
  // ACT: mode 决定是否注入整套静态描述：图生视频首帧已定，再写环境/外观/光线会与首帧冲突。
  // 但必须同时确认本次真的有首帧；startFrameOptional 只有尾帧时不能删掉人物外观、场景与光色。
  // ACT: {{ref N}} 仍按 referenceOrder 的全局位置（文本占号）；Picture 只认 request.images 的真实 1 基槽位。
  // 首尾帧是独立提交字段，不进入 request.images；它们既不占 Picture 槽位，也不进入 imageSlotNumbers。
  // 普通图片槽位缺省按图片出现顺序编号，不能复用含文本的全局位置，否则图文交错时 Picture 会跳号。
  let imageIndex = 0;
  const imageSlotOf = new Map<number, number>();
  input.refs.forEach((ref, index) => {
    if (ref.kind !== "image" || ref.role) return;
    imageIndex += 1;
    imageSlotOf.set(index, ref.slot ?? imageIndex);
  });
  const references = input.refs.map((ref, index) => {
    const slot = imageSlotOf.get(index);
    return {
      number: ref.kind === "text" ? ref.number ?? index + 1 : index + 1,
      kind: ref.kind,
      ...(ref.kind === "text" ? {} : { path: ref.path }),
      ...(ref.kind === "image" && ref.role ? { role: ref.role } : {}),
      ...(slot !== undefined ? { slot } : {}),
    };
  });
  const imageSlotNumbers = input.subjectImageSlots ?? [...imageSlotOf.values()];
  const basePrompt = input.ir
    ? dialectAdapters[input.dialect].render(input.ir, {
      firstFrame: actualStartFrame(input),
      references,
      imageSlotNumbers,
    })
    : input.prompt.trim();
  const prompt = [
    basePrompt,
    ...texts.map(({ number, text }) => `上游文本 ${number}：\n${text}`),
  ].filter(Boolean).join("\n\n");
  return { prompt, issues, warnings };
}
