import { t, translateMessage, validationOptions } from "@/lib/i18n";

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, unlink } from "@easyvideogen/file";
import { dirname, join } from "node:path";
import { createContext, SourceTextModule } from "node:vm";
import { supportsAliyunWanModel, type AudioConvertOptions, type Provider, type ProviderTools } from "@easyvideogen/providers";
import { parse, parseExpression } from "@babel/parser";
import { z } from "zod";
import conf from "@/utils/conf";
import { convertAudio } from "@/utils/media/audioProcessor";
import { getMediaDiscoveryProfile } from "@/utils/media/discovery";
import { deleteMediaModelOverrides, mergeMediaModelOverrides, saveDiscoveredMediaModels, saveUserMediaModels, stableStringify, type MediaModelConfig } from "@/utils/media/modelOverrides";
import { isBuiltInMediaProvider } from "@/utils/media/builtinProviders";
import { createWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { lockWorkspaceFiles, writeWorkspaceFile } from "@/utils/workspace/files";

type Expression = Extract<ReturnType<typeof parseExpression>, { type: "ParenthesizedExpression" }>["expression"];
type ObjectExpression = Extract<Expression, { type: "ObjectExpression" }>;

const providerTranspiler = new Bun.Transpiler({ loader: "ts", target: "bun", define: { require: "undefined" } });

const providerIdSchema = z.string().max(96).regex(/^[a-z][a-zA-Z0-9]*$/)
  .refine(value => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value), "供应商 ID 不能是系统保留文件名");
export const mediaProviderFileSchema = z.string().refine(value => value.endsWith(".ts") && providerIdSchema.safeParse(value.slice(0, -3)).success, "供应商文件名无效");
const providerRulesSchema = z.array(z.record(z.string(), z.json()));
export const mediaModelsSchema = z.array(z.object({
  id: z.string().min(1).max(200).refine(value => !!value.trim()),
  label: z.string().min(1).max(200).refine(value => !!value.trim()),
  type: z.enum(["text", "image", "video", "audio"]),
  rules: providerRulesSchema.optional(),
}).catchall(z.json())).max(2000).refine(models => new Set(models.map(model => model.id)).size === models.length, "模型 ID 不能重复");

function invalid(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

// ACT: 只认常见 HTML 标签，避免误伤 <Subject 1>、<Picture 1> 这类供应商提示词占位符。
const htmlTagPattern = /<\/?(?:a|b|blockquote|br|button|code|div|em|footer|form|h[1-6]|header|hr|iframe|img|input|label|li|link|main|meta|nav|ol|p|pre|script|section|small|span|strong|style|table|tbody|td|th|thead|title|tr|u|ul)\b[^>]*>|<!--/i;

function mediaErrorMessage(value: unknown, config: Record<string, unknown>, depth = 0): string {
  if (depth > 6 || value == null) return "";
  let message = "";
  if (typeof value === "string") {
    message = value.trim();
    if (/^[\[{]/.test(message)) {
      try { message = mediaErrorMessage(JSON.parse(message), config, depth + 1); }
      catch { /* ACT: 非 JSON 错误正文按纯文本显示。 */ }
    }
  } else if (Array.isArray(value)) {
    message = value.slice(0, 10).map(item => mediaErrorMessage(item, config, depth + 1)).filter(Boolean).join("；");
  } else if (typeof value === "object") {
    const data = value as Record<string, unknown>;
    const messages: string[] = [];
    // ACT: 供应商错误码（如 model_unavailable / ModelNotOpen / InvalidParameter）常只在 code 字段，
    // 一并保留在原始错误文本里，失败分类才能区分模型不可用、参数契约与文件过大。
    for (const key of ["failReason", "fail_reason", "error", "errors", "detail", "details", "error_description", "code", "error_code", "errorCode", "data", "task", "message", "msg", "status_msg"]) {
      if ((key === "data" || key === "task") && typeof data[key] !== "object") continue;
      const detail = mediaErrorMessage(data[key], config, depth + 1);
      if (detail) messages.push(...detail.split("\n"));
    }
    message = [...new Set(messages)].join("\n");
    if (!message && typeof data.data === "string") message = mediaErrorMessage(data.data, config, depth + 1);
  }
  if (!message) return "";
  // ACT: 原始 HTML 错误页只保留页面前的可读摘要；零散 HTML 标签剥离，不把页面正文展示给用户。
  const html = /<\s*(?:!doctype|html|head|body)\b/i.exec(message);
  if (html) message = message.slice(0, html.index).trim();
  if (htmlTagPattern.test(message)) message = message.replace(new RegExp(htmlTagPattern.source, "gi"), " ").replace(/<!--[\s\S]*?(?:-->|$)/g, " ").replace(/\s+/g, " ").trim();
  if (!message) return "";
  for (const [key, secret] of Object.entries(config)) {
    if (!/api.?key|secret|token|password|authorization|cookie/i.test(key) || typeof secret !== "string" || !secret.trim()) continue;
    const token = secret.trim().replace(/^Bearer\s*/i, "");
    if (token) message = message.replaceAll(token, "••••••");
  }
  return message.replace(/(Bearer\s+)[^\s"'<>]+/gi, "$1••••••")
    .replace(/([?&][^=&#\s]+)=[^&#\s"'<>]*/g, "$1=••••••")
    .replace(/((?:api[_-]?key|secret|token|password|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"',;}&<>]+/gi, "$1••••••")
    .slice(0, 4000);
}

function createMediaTools(fetcher: typeof fetch = fetch): ProviderTools["media"] {
  async function bytes(input: MediaInput) {
    if (input.type === "base64") return Buffer.from(input.data.replace(/^data:[^;]+;base64,/, ""), "base64");
    if (input.type === "binary") return Buffer.from(input.data);
    const response = await fetcher(input.url);
    if (!response.ok) throw new Error(t`读取图片失败：HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  return {
    async inspectImage(input: MediaInput) {
      const metadata = await new Bun.Image(await bytes(input)).metadata();
      return { width: metadata.width, height: metadata.height, format: metadata.format };
    },
    async resizeImage(input, options) {
      if (!options.width && !options.height) throw new Error("图片缩放至少需要指定宽度或高度");
      const source = await bytes(input);
      const metadata = await new Bun.Image(source).metadata();
      const width = Math.max(1, Math.round(options.width ?? metadata.width * (options.height! / metadata.height)));
      const height = Math.max(1, Math.round(options.height ?? metadata.height * (options.width! / metadata.width)));
      const image = new Bun.Image(source).resize(width, height, { fit: "fill" });
      const format = options.format ?? (metadata.format === "jpeg" || metadata.format === "webp" ? metadata.format : "png");
      const quality = Math.min(100, Math.max(1, Math.round(options.quality ?? 92)));
      if (format === "jpeg") image.jpeg({ quality });
      else if (format === "webp") image.webp({ quality });
      else image.png();
      return { type: "binary", data: new Uint8Array(await image.buffer()), mimeType: `image/${format === "jpeg" ? "jpeg" : format}`, name: input.name };
    },
  };
}
async function responseErrorMessage(response: Response, config: Record<string, unknown>) {
  if (!response.body || !/json|text|^$/i.test(response.headers.get("content-type") ?? "")) return "";
  const reader = response.clone().body!.getReader();
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 3000);
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    // ACT: 错误正文最多读取 16 KB / 3 秒；大响应须由供应商在标准错误字段中提供摘要。
    while (size < 16000) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, 16000 - size), { stream: true });
      size += value.byteLength;
    }
    return mediaErrorMessage(text + decoder.decode(), config);
  } catch { return ""; }
  finally { clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

type ProviderRequestEvidence = {
  requests: number;
  requestBodyBytes: (number | null)[];
  responses: { status: number; bodyBytes?: number }[];
};

// ACT: 只读统计真实发出的请求体字节；拿不到（如表单/流）记 null，不读取原始正文。
async function requestBodyBytesOf(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<number | null> {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") return new TextEncoder().encode(body).byteLength;
    if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (ArrayBuffer.isView(body)) return body.byteLength;
    if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return new TextEncoder().encode(body.toString()).byteLength;
    return null;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    try { return (await input.clone().arrayBuffer()).byteLength; }
    catch { return null; }
  }
  return null;
}

type StructuredFailure = { status?: number; statusCode?: number; stage?: string; retryAfterMs?: number; retryAfter?: number };

function finiteNumber(value: unknown): number | undefined {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(numeric) ? numeric : undefined;
}

function structuredFailureOf(error: unknown): StructuredFailure {
  const record = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const cause = (record.cause && typeof record.cause === "object" ? record.cause : {}) as Record<string, unknown>;
  const status = [record.status, record.statusCode, record.httpStatus, cause.status, cause.statusCode, cause.httpStatus]
    .map(finiteNumber).find(value => value !== undefined && value >= 400 && value <= 599);
  const statusCode = [record.statusCode, cause.statusCode, record.status, cause.status]
    .map(finiteNumber).find(value => value !== undefined && value >= 400 && value <= 599);
  const stage = typeof record.stage === "string" && record.stage.trim() ? record.stage.trim()
    : typeof cause.stage === "string" && cause.stage.trim() ? cause.stage.trim() : undefined;
  const retryAfterMs = [record.retryAfterMs, cause.retryAfterMs].map(finiteNumber).find(value => value !== undefined && value >= 0);
  const retryAfter = [record.retryAfter, cause.retryAfter].map(finiteNumber).find(value => value !== undefined && value >= 0);
  return {
    ...(status !== undefined ? { status } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

function unwrap(expression: Expression): Expression {
  while (expression.type === "TSAsExpression" || expression.type === "TSSatisfiesExpression" || expression.type === "ParenthesizedExpression" || expression.type === "TSTypeAssertion") {
    expression = expression.expression;
  }
  return expression;
}

function properties(object: ObjectExpression) {
  const result = new Map<string, ObjectExpression["properties"][number]>();
  for (const property of object.properties) {
    if (property.type === "SpreadElement" || property.computed) invalid("供应商对象和模型配置不能使用展开或计算属性");
    const name = property.key.type === "Identifier" ? property.key.name : property.key.type === "StringLiteral" ? property.key.value : undefined;
    if (name === undefined || result.has(name)) invalid("供应商对象和模型配置包含无效或重复属性");
    result.set(name, property);
  }
  return result;
}

function literal(value: Expression): z.infer<ReturnType<typeof z.json>> {
  const expression = unwrap(value);
  if (expression.type === "NumericLiteral" && !Number.isFinite(expression.value)) invalid("models 数值必须有限");
  if (expression.type === "StringLiteral" || expression.type === "NumericLiteral" || expression.type === "BooleanLiteral") return expression.value;
  if (expression.type === "NullLiteral") return null;
  if (expression.type === "TemplateLiteral" && !expression.expressions.length) return expression.quasis[0]?.value.cooked ?? "";
  if (expression.type === "UnaryExpression" && (expression.operator === "-" || expression.operator === "+") && expression.argument.type === "NumericLiteral") {
    if (!Number.isFinite(expression.argument.value)) invalid("models 数值必须有限");
    return expression.operator === "-" ? -expression.argument.value : expression.argument.value;
  }
  if (expression.type === "ArrayExpression") return expression.elements.map(item => {
    if (!item || item.type === "SpreadElement") invalid("models 仅支持 JSON 字面量");
    return literal(item);
  });
  if (expression.type === "ObjectExpression") return Object.fromEntries([...properties(expression)].map(([name, property]) => {
    if (property.type !== "ObjectProperty" || property.shorthand) invalid("models 仅支持 JSON 字面量");
    return [name, literal(property.value as Expression)];
  }));
  return invalid("供应商元数据和 models 必须直接使用字面量");
}

function parseProvider(source: string) {
  if (Buffer.byteLength(source, "utf8") > 2 * 1024 * 1024) invalid("供应商文件不能超过 2 MB");
  let module: ReturnType<typeof parse>;
  try { module = parse(source, { sourceType: "module", plugins: ["typescript"] }); }
  catch (err) { return invalid(t`供应商 TypeScript 语法错误：${err instanceof Error ? err.message : String(err)}`); }
  const exported = module.program.body.find(item => item.type === "ExportDefaultDeclaration");
  if (!exported || exported.type !== "ExportDefaultDeclaration") {
    const legacy = module.program.body.some(item => {
      if (item.type !== "ExpressionStatement" || item.expression.type !== "AssignmentExpression") return false;
      const target = item.expression.left;
      if (target.type !== "MemberExpression" || target.object.type !== "Identifier" || target.object.name !== "exports") return false;
      const name = !target.computed && target.property.type === "Identifier" ? target.property.name
        : target.computed && target.property.type === "StringLiteral" ? target.property.value : "";
      return ["vendor", "textRequest", "imageRequest", "videoRequest", "ttsRequest"].includes(name);
    });
    if (legacy) invalid("检测到旧版供应商 TS（旧版导出格式），无法在当前版本中使用。请在「添加自定义媒体供应商」中点击「一键复制提示词」，结合旧代码和接口资料重新生成新版代码后再导入。");
    invalid("供应商须通过 export default 导出对象");
  }
  const object = unwrap(exported.declaration as Expression);
  if (object.type !== "ObjectExpression") invalid("供应商须直接导出对象字面量");
  const entries = properties(object);
  function value(name: string) {
    const property = entries.get(name);
    if (!property) return undefined;
    const allowConstant = name === "version" || name === "rules";
    if (property.type !== "ObjectProperty" || (property.shorthand && !allowConstant)) invalid(t`${name} 必须直接使用字面量`);
    let expression = unwrap(property.value as Expression);
    if (allowConstant && expression.type === "Identifier") {
      const identifier = expression.name;
      const declaration = module.program.body.flatMap(item => item.type === "VariableDeclaration" && item.kind === "const" ? item.declarations : [])
        .find(item => item.id.type === "Identifier" && item.id.name === identifier);
      if (!declaration?.init) invalid(t`${name} 必须使用字面量或顶层 const 常量`);
      expression = declaration.init;
    }
    return literal(expression);
  }
  const id = value("id");
  const label = value("label");
  const icon = value("icon");
  const version = value("version");
  const readme = value("readme");
  const modelsUrl = value("modelsUrl");
  if (!providerIdSchema.safeParse(id).success) invalid("供应商 ID 必须为小驼峰文件名");
  if (typeof label !== "string" || !label.trim() || label.length > 200) invalid("供应商名称无效");
  if (icon !== undefined && typeof icon !== "string") invalid("供应商图标必须为字符串");
  if (version !== undefined && (typeof version !== "string" || !version.trim())) invalid("供应商版本必须为非空字符串");
  if (readme !== undefined && typeof readme !== "string") invalid("供应商说明必须为字符串");
  if (modelsUrl !== undefined && !z.url({ protocol: /^https?$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash;
  }).safeParse(modelsUrl).success) invalid("模型列表地址须为不含凭据或片段的 HTTP URL");
  const models = mediaModelsSchema.safeParse(value("models") ?? [], validationOptions());
  if (!models.success) invalid(models.error.issues.map(issue => translateMessage(issue.message)).join("; "));
  const rules = providerRulesSchema.safeParse(value("rules") ?? []);
  if (!rules.success) invalid("供应商 rules 必须为表单配置对象数组");
  return { object, modelProperty: entries.get("models"), id: id as string, label, icon, version: version?.trim(), readme, modelsUrl: modelsUrl as string | undefined, rules: rules.data, models: models.data,
    supportsPrice: entries.has("getPrice"), supportsBalance: entries.has("getBalance") };
}

function metadata(fileName: string, source: string) {
  const { id, label, icon, version, readme, modelsUrl, rules, models, supportsPrice, supportsBalance } = parseProvider(source);
  if (fileName !== `${id}.ts`) invalid("供应商 ID 与文件名不一致");
  return { fileName, id, label, icon, version, readme, modelsUrl, rules, models: [...models],
    supportsPrice, supportsBalance, revision: createHash("sha256").update(source).digest("hex"), loadError: "" };
}

export function validateMediaProviderSource(source: string) {
  const { id } = parseProvider(source);
  return metadata(`${id}.ts`, source);
}

// ACT: 发现/手改模型存于独立覆盖层，内置供应商源文件继续按内容哈希同步，不会被用户改动污染。
async function withMediaModelState<T extends { id: string; models: readonly unknown[] }>(provider: T) {
  const profile = getMediaDiscoveryProfile(provider.id);
  const builtIn = isBuiltInMediaProvider(provider.id);
  const models = await mergeMediaModelOverrides(provider.id, provider.models as MediaModelConfig[], builtIn);
  return {
    ...provider,
    // ACT: 历史覆盖层可能仍存有适配器不支持的发现模型；读取时一并排除（用户手改模型保留），保证 UI 与 agent 可选列表一致。
    models: provider.id === "aliyunWan"
      ? models.filter(model => model.capabilitySource === "user" || supportsAliyunWanModel(model.id))
      : models,
    builtIn,
    ...(profile ? { discovery: true } : {}),
    ...(profile?.note ? { discoveryNote: profile.note } : {}),
  };
}

async function directory(create = false) {
  const path = join(dirname(conf.path), "providers");
  if (create) {
    await mkdir(dirname(conf.path), { recursive: true });
    await mkdir(path).catch((err: NodeJS.ErrnoException) => { if (err.code !== "EEXIST") throw err; });
  }
  const info = await lstat(path).catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return null; throw err; });
  if (info && (info.isSymbolicLink() || !info.isDirectory())) invalid("供应商目录不能是符号链接或文件", 403);
  return info ? path : null;
}

async function readProvider(path: string, fileName: string) {
  if (!mediaProviderFileSchema.safeParse(fileName).success) invalid("供应商文件名无效");
  const file = join(path, fileName);
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) invalid("供应商文件不能是符号链接或目录", 403);
  if (info.size > 2 * 1024 * 1024) invalid("供应商文件不能超过 2 MB");
  const source = await readFile(file, "utf8");
  return { fileName, id: fileName.slice(0, -3), source, revision: createHash("sha256").update(source).digest("hex") };
}

async function readMediaProvider(id: string) {
  if (!providerIdSchema.safeParse(id).success) invalid("供应商 ID 无效");
  const path = await directory();
  if (!path) invalid("请先在设置中配置模型供应商", 404);
  const current = await readProvider(path, `${id}.ts`).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") invalid("请先在设置中配置模型供应商", 404);
    throw error;
  });
  return { ...metadata(current.fileName, current.source), source: current.source };
}

export async function getMediaProvider(id: string) {
  return withMediaModelState(await readMediaProvider(id));
}

export async function listMediaProviders() {
  const path = await directory();
  if (!path) return [];
  const files = await readdir(path, { withFileTypes: true });
  return Promise.all(files.filter(file => file.isFile() && mediaProviderFileSchema.safeParse(file.name).success)
    .sort((left, right) => left.name.localeCompare(right.name)).map(async file => {
      let current = { fileName: file.name, id: file.name.slice(0, -3), source: "", revision: "" };
      try {
        current = await readProvider(path, file.name);
        return await withMediaModelState(metadata(current.fileName, current.source));
      } catch (error) {
        // ACT: 元数据损坏不影响其他供应商；仍保留原文版本，允许用户明确删除。
        const { source, ...file } = current;
        return { ...file, label: current.id, version: "", readme: "", rules: [], models: [], loadError: translateMessage(error instanceof Error ? error.message : "供应商文件无法读取") };
      }
    }));
}

export async function addMediaProvider(source: string) {
  const result = validateMediaProviderSource(source);
  const { fileName } = result;
  const path = join((await directory(true))!, fileName);
  const release = lockWorkspaceFiles([path]);
  try { await writeWorkspaceFile(path, source, true); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") invalid(t`媒体供应商“${result.label}”已安装，请在「设置 → 媒体模型」中编辑，或先删除后重新安装。`, 409);
    throw error;
  }
  finally { release(); }
  return withMediaModelState(result);
}

function capabilitySourceOf(value: unknown): "static" | "discovered" | "user" | undefined {
  return value === "static" || value === "discovered" || value === "user" ? value : undefined;
}

function sameModelPayload(left: Record<string, unknown>, right: Record<string, unknown>) {
  const strip = (model: Record<string, unknown>) => {
    const copy = { ...model };
    delete copy.capabilitySource;
    return stableStringify(copy);
  };
  return strip(left) === strip(right);
}

export async function saveMediaProvider(fileName: string, models: z.infer<typeof mediaModelsSchema>, revision: string, expectedApiKey?: string, origin: "user" | "discovery" = "user") {
  if (!mediaProviderFileSchema.safeParse(fileName).success) invalid("供应商文件名无效");
  const checked = mediaModelsSchema.safeParse(models, validationOptions());
  if (!checked.success) invalid(checked.error.issues.map(issue => translateMessage(issue.message)).join("; "));
  const path = await directory();
  if (!path) invalid("供应商文件不存在", 404);
  const release = lockWorkspaceFiles([join(path, fileName)]);
  try {
    const current = await readProvider(path, fileName);
    if (current.revision !== revision) invalid("供应商文件已被修改，请刷新页面后再编辑", 409);
    const base = metadata(fileName, current.source);
    if (expectedApiKey !== undefined && getMediaProviderApiKey(base.id) !== expectedApiKey) invalid("供应商配置已变更，请重试", 409);
    if (getMediaDiscoveryProfile(base.id)) {
      // ACT: 内置可发现供应商的模型改动写入覆盖层，源文件继续由构建内容哈希同步。
      if (origin === "user") await saveUserMediaModels(base.id, checked.data, base.models as MediaModelConfig[]);
      return withMediaModelState(base);
    }
    const previousById = new Map(base.models.map(model => [model.id, model]));
    const next = checked.data.map(model => {
      const previous = previousById.get(model.id);
      const previousSource = capabilitySourceOf(previous?.capabilitySource);
      if (origin === "discovery" && previousSource === "user") return previous!;
      if (origin === "discovery" && previousSource === "static") {
        return { ...previous, label: model.label ?? previous!.label, type: model.type ?? previous!.type, capabilitySource: isBuiltInMediaProvider(base.id) ? "static" : "user" };
      }
      if (origin === "discovery" && previous) return { ...model, capabilitySource: previousSource ?? "discovered" };
      if (origin === "user" && previous && sameModelPayload(model, previous)) return { ...model, capabilitySource: previousSource };
      // ACT: 首次发现的新模型没有 previous，必须落 discovered；否则会被后续发现当成 user 永久跳过。
      return { ...model, capabilitySource: origin === "discovery" ? "discovered" as const : "user" as const };
    });
    const { object, modelProperty } = parseProvider(current.source);
    const newline = current.source.includes("\r\n") ? "\r\n" : "\n";
    const formatted = JSON.stringify(next, null, 2).replace(/\n/g, `${newline}  `);
    const start = modelProperty?.type === "ObjectProperty" ? modelProperty.value.start! : object.start! + 1;
    const end = modelProperty?.type === "ObjectProperty" ? modelProperty.value.end! : start;
    const replacement = modelProperty ? formatted : `${newline}  models: ${formatted},`;
    // ACT: 只替换 models 源码区间，保留供应商函数及其余用户编辑。
    const source = current.source.slice(0, start) + replacement + current.source.slice(end);
    const result = metadata(fileName, source);
    await writeWorkspaceFile(join(path, fileName), source);
    return result;
  } finally { release(); }
}

export function getMediaProviderApiKey(id: string) {
  const value: unknown = conf.get(`settings.mediaProviderConfigs.${id}.apiKey`);
  return typeof value === "string" ? value.trim().replace(/^Bearer(?:\s+|$)/i, "").trim() : "";
}

export async function refreshMediaProviderModels(fileName: string, revision?: string, modelType?: ModelType, expectedApiKey?: string) {
  if (!mediaProviderFileSchema.safeParse(fileName).success) invalid("供应商文件名无效");
  const provider = await readMediaProvider(fileName.slice(0, -3));
  if (revision !== undefined && revision !== provider.revision) invalid("供应商文件已被修改，请刷新页面后再获取", 409);
  const profile = getMediaDiscoveryProfile(provider.id);
  if (!profile && !provider.modelsUrl) invalid("供应商未配置 modelsUrl");
  const apiKey = getMediaProviderApiKey(provider.id);
  if (!apiKey && provider.rules.some(rule => rule?.field === "apiKey")) invalid("请先在媒体模型设置中配置供应商 API Key");
  if (expectedApiKey !== undefined && apiKey !== expectedApiKey) invalid("供应商配置已变更，请重试", 409);
  if (profile) {
    if (profile.mode !== "remote") {
      return { ...(await withMediaModelState(provider)), discoveryNotice: profile.note ?? "" };
    }
    const discovered = await profile.discover({
      apiKey,
      modelsUrl: provider.modelsUrl ?? profile.defaultModelsUrl,
    });
    if (!discovered.length) throw new Error(t`未获取到媒体模型，保留原有列表`);
    await saveDiscoveredMediaModels(provider.id, discovered.map(({ capabilityHint, ...model }) => ({
      ...model, ...(capabilityHint ? { discoveryHint: capabilityHint } : {}),
      capabilitySource: "discovered" as const, capabilitiesUnknown: true,
    })), provider.models as MediaModelConfig[]);
    return withMediaModelState(provider);
  }
  const modelTypes = [modelType];
  // ACT: 各类型只并行获取，汇总后保存一次，避免同一供应商文件发生版本冲突。
  const models = (await Promise.all(modelTypes.map(async requestedModelType => {
    const modelsUrl = new URL(provider.modelsUrl!);
    if (requestedModelType) modelsUrl.searchParams.set("type", requestedModelType);
    const response = await fetch(modelsUrl, {
      headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(30000), redirect: "error",
    });
    if (!response.ok) throw new Error(t`获取媒体模型列表失败（HTTP ${response.status}）`);
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new Error(t`模型列表返回的不是有效 JSON`); }
    const result = z.object({ data: z.array(mediaModelsSchema.element.partial({ label: true, type: true }).extend({
      modelInfo: z.object({
        mode: z.array(z.union([z.string().min(1), z.array(z.string().min(1))])).optional(),
        audio: z.union([z.literal("optional"), z.boolean()]).optional(),
        durationResolutionMap: z.array(z.object({ duration: z.array(z.number().positive()), resolution: z.array(z.string().min(1)) })).optional(),
        imageSizes: z.array(z.string().min(1)).optional(),
        imageRatios: z.array(z.string().min(1)).optional(),
      }).catchall(z.json()).optional(),
    })).max(2000) }).parse(payload);
    if (!result.data.length) throw new Error("未获取到媒体模型，保留原有列表");
    const requestedType = z.enum(["text", "image", "video", "audio"]).safeParse(modelsUrl.searchParams.get("type"));
    return result.data.map(({ modelInfo, ...model }) => {
      const id = model.id.trim();
      const previous = provider.models.find(item => item.id === id);
      const previousSource = capabilitySourceOf(previous?.capabilitySource);
      const type = model.type ?? (requestedType.success ? requestedType.data : previous?.type);
      if (!type) invalid(t`模型 ${id} 缺少 type，请在返回数据或 modelsUrl 的 type 参数中指定`);
      if (requestedType.success && type !== requestedType.data) invalid(t`模型 ${id} 的 type 与请求类型不一致`);
      // ACT: 用户手改过的模型不被自动发现覆盖；其余沿用已发现/静态来源。
      if (previousSource === "user") return previous!;
      // ACT: modelInfo 覆盖已有能力；缺省字段沿用同名配置，新模型不猜测生成能力。
      const merged = { ...previous, ...model, ...modelInfo, id, label: model.label ?? previous?.label
        ?? (typeof model.display_name === "string" ? model.display_name : typeof model.displayName === "string" ? model.displayName : id), type,
        capabilitySource: previousSource ?? "discovered",
        capabilitiesUnknown: modelInfo && Object.keys(modelInfo).length ? false : previous?.capabilitiesUnknown ?? true };
      Reflect.deleteProperty(merged, "modelInfo");
      return merged;
    });
  }))).flat();
  const incomingIds = new Set(models.map(model => model.id));
  const returnedTypes = new Set(models.map(model => model.type));
  const preserved = provider.models.filter(model => !incomingIds.has(model.id)
    && (capabilitySourceOf(model.capabilitySource) === "user" || !returnedTypes.has(model.type)));
  return saveMediaProvider(fileName, [...preserved, ...models], provider.revision, apiKey, "discovery");
}

export async function deleteMediaProvider(fileName: string, revision: string) {
  if (!mediaProviderFileSchema.safeParse(fileName).success) invalid("供应商文件名无效");
  const path = await directory();
  if (!path) invalid("供应商文件不存在", 404);
  const file = join(path, fileName);
  const release = lockWorkspaceFiles([file]);
  try {
    const current = await readProvider(path, fileName);
    if (current.revision !== revision) invalid("供应商文件已被修改，请刷新页面后再删除", 409);
    await unlink(file);
    await deleteMediaModelOverrides(current.id);
    conf.delete(`settings.mediaProviderConfigs.${current.id}`);
  } finally { release(); }
}

export async function loadMediaProviderSource(source: string, config: Record<string, unknown> = {}, signal?: AbortSignal, fetchRequest = fetch, cwd?: string) {
  signal?.throwIfAborted();
  const { id } = parseProvider(source);
  // ACT: VM 只隔离可信供应商的全局上下文；不可信代码需要独立进程等更强隔离。
  const context = createContext({
    Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, Blob,
    AbortController, AbortSignal, setTimeout, clearTimeout,
  }, { codeGeneration: { strings: false, wasm: false } });
  const rejectImport = () => { throw new Error("供应商不能导入模块，请使用 this.tool 中的宿主工具"); };
  const module = new SourceTextModule(providerTranspiler.transformSync(source), {
    context,
    identifier: `${id}.ts`,
    importModuleDynamically: rejectImport,
  });
  await module.link(rejectImport);
  await module.evaluate({ timeout: 1000 });
  signal?.throwIfAborted();
  const definition = (module.namespace as { default: Provider }).default;
  const rules = Array.isArray(definition.rules) ? definition.rules : [];
  const providerConfig = { ...Object.fromEntries(rules.map(rule => [rule.field, rule.value])), ...structuredClone(config) };
  const provider = {
    ...definition,
    // 查询上下文使用原始注入 fetch，避免继承某次生成请求的取消信号。
    queryFetch: fetchRequest,
    sourceRevision: createHash("sha256").update(source).digest("hex"),
    config: providerConfig,
    signal,
    tool: {
      fetch: signal ? Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        signal.throwIfAborted();
        const requestSignal = init?.signal === null ? undefined : init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return fetchRequest(input, { ...init, signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal });
      }, { preconnect: fetchRequest.preconnect }) as typeof fetch : fetchRequest,
      hash: Bun.hash,
      errorMessage: (value: unknown) => mediaErrorMessage(value, providerConfig),
      image: Bun.Image,
      media: createMediaTools(fetchRequest),
      audio: { convert: (input: Uint8Array, options: AudioConvertOptions) => convertAudio(input, options, signal) },
      ffmpeg: async () => {
        if (!cwd) throw new Error("当前操作没有工作目录，无法使用 FFmpeg");
        return createWorkspaceFfmpeg(cwd, signal);
      },
    } satisfies ProviderTools,
  };
  // ACT: 记录真正发往供应商的 HTTP 请求数；任务层据此区分“本地参数校验失败（未受理）”与“可能已受理”。
  let submissionRequests = 0;
  let latestRequestEvidence: ProviderRequestEvidence = { requests: 0, requestBodyBytes: [], responses: [] };
  for (const [name, generate] of [
    ["generateImage", definition.generateImage],
    ["generateVideo", definition.generateVideo],
    ["generateAudio", definition.generateAudio],
  ] as const) {
    if (!generate) continue;
    Object.assign(provider, { [name]: async (request: ImageRequest | VideoRequest | AudioRequest) => {
      let failure: { status?: number; message: string } | undefined;
      let pendingRequests = 0;
      let overlappingRequests = false;
      let requestCount = 0;
      // ACT: 只读记录本轮真实请求证据（创建次数、请求体字节、响应状态），不保存原始正文或密钥，不影响返回值与抛错。
      const evidence: ProviderRequestEvidence = { requests: 0, requestBodyBytes: [], responses: [] };
      latestRequestEvidence = evidence;
      const tool = { ...provider.tool, fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        submissionRequests++;
        if (++pendingRequests > 1) overlappingRequests = true;
        const requestId = ++requestCount;
        failure = undefined;
        const bodyBytes = await requestBodyBytesOf(input, init);
        evidence.requests += 1;
        evidence.requestBodyBytes.push(bodyBytes);
        try {
          const response = await provider.tool.fetch(input, init);
          evidence.responses.push({ status: response.status });
          if (!response.ok) failure = { status: response.status, message: await responseErrorMessage(response, provider.config) };
          else {
            const readJson = response.json;
            Object.assign(response, { json: async function(this: Response) {
              const result = await readJson.call(this);
              if (this === response && requestId === requestCount && !overlappingRequests && result && typeof result === "object") {
                const data = result as Record<string, unknown>;
                const failed = [data, data.data, data.task].some(item => {
                  if (!item || typeof item !== "object") return false;
                  const state = item as Record<string, unknown>;
                  return ["failed", "failure", "error", "rejected"].includes(String(state.status ?? state.state ?? "").toLowerCase())
                    || state.success === false || (typeof state.code === "number" && state.code >= 400 && state.code < 600);
                });
                if (failed) failure = { message: mediaErrorMessage(result, provider.config) };
              }
              return result;
            } });
          }
          return response;
        } finally { pendingRequests--; }
      }, { preconnect: provider.tool.fetch.preconnect }) as typeof fetch };
      const context = { ...provider, tool };
      try {
        const prepared = definition.processMedia ? await definition.processMedia.call(context, request) : request;
        // ACT: 预处理沿用原生成类型，在动态分发边界按对应方法收窄请求。
        if (name === "generateImage") return await generate.call(context, prepared as ImageRequest);
        if (name === "generateVideo") return await generate.call(context, prepared as VideoRequest);
        return await generate.call(context, prepared as AudioRequest);
      }
      catch (error) {
        const info = error as { name?: unknown; message?: unknown } | null;
        if (signal?.aborted || info?.name === "AbortError") throw error;
        const structured = structuredFailureOf(error);
        const originalMessage = typeof error === "string" ? error : typeof info?.message === "string" ? info.message : "";
        let message = mediaErrorMessage(error, provider.config);
        if (!message) {
          // ACT: 原始 HTML 错误页不展示；无可用文案时保留 HTTP 状态兜底，无状态且非 HTML 仍按原错误上抛。
          if (!/<\s*(?:!doctype|html|head|body)\b/i.test(originalMessage) && structured.status === undefined) throw error;
          message = structured.status !== undefined ? "HTTP " + structured.status : "供应商返回错误：响应内容不是可读文本";
        }
        // ACT: 只补充串行请求中匹配的错误；并发时无法精确关联响应，由适配器使用 errorMessage 提取。
        const matchesFailure = failure?.status !== undefined
          ? new RegExp(`\\b(?:HTTP|status(?: code)?)\\s*[:：]?\\s*${failure.status}[)）.。\\s]*$`, "i").test(message)
          : failure?.message.includes(message) || /(?:未返回任务\s*ID|^(?:图片|视频)?生成失败|^素材审核失败)$/.test(message);
        if (!overlappingRequests && failure?.message && matchesFailure) {
          message = [...new Set([...message.split("\n"), ...failure.message.split("\n")])].join("\n").slice(0, 4000);
        }
        // ACT: 原样传递供应商给出的结构化 status/statusCode/stage/Retry-After；只有缺失时才从文案兜底猜状态。
        const textStatus = /(?:^|[^A-Za-z0-9])HTTP\s*[:：]?\s*(\d{3})/i.exec(message)?.[1];
        const numericTextStatus = Number(textStatus);
        const resolvedStatus = structured.status
          ?? (Number.isFinite(numericTextStatus) && numericTextStatus >= 400 && numericTextStatus <= 599 ? numericTextStatus : undefined);
        const patch: Record<string, unknown> = {};
        if (resolvedStatus !== undefined) {
          patch.status = resolvedStatus;
          patch.statusCode = structured.statusCode ?? resolvedStatus;
        }
        if (structured.stage !== undefined) patch.stage = structured.stage;
        if (structured.retryAfterMs !== undefined) patch.retryAfterMs = structured.retryAfterMs;
        if (structured.retryAfter !== undefined) patch.retryAfter = structured.retryAfter;
        if (message === originalMessage) {
          // ACT: 适配器自带的错误已含完整报文；仍补齐缺失的结构化字段，任务层才能按创建阶段 4xx 明确拒绝处理。
          if (error && typeof error === "object" && Object.keys(patch).length) {
            const missing: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(patch)) if ((error as Record<string, unknown>)[key] === undefined) missing[key] = value;
            if (Object.keys(missing).length) Object.assign(error, missing);
          }
          throw error;
        }
        throw Object.assign(new Error(message), typeof error === "object" ? error : undefined, {
          message, cause: error,
          ...patch,
        });
      }
    } });
  }
  // ACT: 查询上下文同样绑定供应商配置、工具与取消信号，避免 getJob 内 this 指向原始定义而丢失 this.tool。
  if (definition.getJob) {
    Object.assign(provider, { getJob: (request: ProviderJobRequest) => definition.getJob!.call(provider, request) });
  }
  // ACT: 独立提示词预处理同样在宿主绑定的上下文中执行；调用方只能在用户授权后调用 run，宿主不自动重试。
  if (definition.videoPromptEnhancer) {
    const enhancer = definition.videoPromptEnhancer;
    Object.assign(provider, { videoPromptEnhancer: {
      enabled: (request: VideoPromptEnhancementRequest) => enhancer.enabled.call(provider, request),
      validate: (request: VideoPromptEnhancementRequest) => enhancer.validate.call(provider, request),
      run: (request: VideoRequest) => enhancer.run.call(provider, request),
    } });
  }
  // ACT: 供任务层在异常时判断本次是否已经真正发出请求（供应商适配器可能在 fetch 前抛参数错误）。
  Object.assign(provider, { submissionAttempts: () => submissionRequests > 0 });
  // ACT: 只读请求证据供上游记录实际请求体/创建次数；每次生成调用重新计数，异常路径也可读取。
  Object.assign(provider, { requestEvidence: () => ({
    requests: latestRequestEvidence.requests,
    requestBodyBytes: latestRequestEvidence.requestBodyBytes.slice(),
    responses: latestRequestEvidence.responses.map(item => ({ ...item })),
  }) });
  return provider;
}

// ── 模型能力按部署范围过滤：先校验地域/使用范围/端点/输入模态/许可/预算，再记录版本与种子 ──

export type DeploymentModelAdmissionInput = {
  providerId: string;
  modelId: string;
  version: string;
  region: string;
  allowedRegions: readonly string[];
  usage: string;
  allowedUsage: readonly string[];
  endpoint: string;
  allowedEndpoint: string;
  inputModalities: readonly string[];
  allowedInputModalities: readonly string[];
  weightLicense: string;
  allowedWeightLicenses: readonly string[];
  estimatedBudget: number;
  budgetLimit: number;
  /** 本地是否已有可用权重；无权重时只能由用户手动导入，不自动上传。 */
  weightsAvailable: boolean;
  seed?: number;
  now?: () => number;
};

export type DeploymentModelAdmissionResult =
  | { admitted: true; uploaded: 1; modelVersion: string; version: string; taskId: string; seed: number; reasons: [] }
  | { admitted: false; uploaded: 0; manualImportOnly: boolean; code: "DEPLOYMENT_SCOPE_REJECTED" | "DEPLOYMENT_MANUAL_IMPORT_ONLY"; reasons: string[] };

/**
 * 模型部署准入：地域、使用范围、端点、输入模态、权重许可与预算任一不匹配即拒绝（0 上传），
 * 匹配后返回真实模型版本与任务号并记录种子；无权重时只能手动导入，不自动上传。
 */
export function admitDeploymentModel(input: DeploymentModelAdmissionInput): DeploymentModelAdmissionResult {
  const reasons: string[] = [];
  if (!input.allowedRegions.includes(input.region)) reasons.push(`地域 ${input.region} 不在允许范围`);
  if (!input.allowedUsage.includes(input.usage)) reasons.push(`使用范围 ${input.usage} 不被允许`);
  if (!input.endpoint || input.endpoint !== input.allowedEndpoint) reasons.push("模型端点与授权端点不一致");
  if (!input.inputModalities.length || input.inputModalities.some(modality => !input.allowedInputModalities.includes(modality))) reasons.push("输入模态超出允许范围");
  if (!input.allowedWeightLicenses.includes(input.weightLicense)) reasons.push(`权重许可 ${input.weightLicense} 不被允许`);
  if (!Number.isFinite(input.estimatedBudget) || input.estimatedBudget < 0 || !Number.isFinite(input.budgetLimit) || input.estimatedBudget > input.budgetLimit) reasons.push("估算预算超过部署预算上限");
  if (!input.weightsAvailable) {
    return {
      admitted: false,
      uploaded: 0,
      manualImportOnly: true,
      code: "DEPLOYMENT_MANUAL_IMPORT_ONLY",
      reasons: [...reasons, "本地没有可用权重，只能由用户手动导入，不自动上传"],
    };
  }
  if (reasons.length) return { admitted: false, uploaded: 0, manualImportOnly: false, code: "DEPLOYMENT_SCOPE_REJECTED", reasons };
  const seed = Number.isSafeInteger(input.seed) ? input.seed! : 0;
  return {
    admitted: true,
    uploaded: 1,
    modelVersion: input.version,
    version: input.version,
    taskId: `media-deploy-${createHash("sha256").update(`${input.providerId}:${input.modelId}:${input.version}:${seed}`).digest("hex").slice(0, 16)}`,
    seed,
    reasons: [],
  };
}
