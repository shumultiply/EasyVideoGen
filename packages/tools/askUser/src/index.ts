import { z } from "zod";
import { formatToolArgumentIssues, type ToolPlugin } from "@easyvideogen/tools-scaffold/runtime";

// ACT: 顶层选项统一为对象。字符串/对象 anyOf 只会让模型在 DeepSeek 上反复传错字段；
// 旧字符串调用方由运行时 QuestionRequest 兼容，不进入工具 JSON Schema。
const optionSchema = z.strictObject({
  value: z.string().trim().min(1).max(300),
  label: z.string().trim().min(1).max(300),
  description: z.string().trim().max(600).optional(),
});

const optionsSchema = z.array(optionSchema).min(1).max(8)
  .refine(options => new Set(options.map(option => option.value)).size === options.length, "选项不能重复");
const fieldOptionsSchema = z.array(z.string().trim().min(1).max(300)).max(20)
  .refine(options => new Set(options).size === options.length, "选项不能重复");

const fieldSchema = z.object({
  field: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/)
    .refine(field => !["constructor", "prototype", "__proto__"].includes(field), "字段名不可用")
    .describe("唯一的小驼峰字段名，例如 duckRef；仅英文字母和数字，不能包含下划线或短横线"),
  title: z.string().trim().min(1).max(200),
  type: z.enum(["input", "textarea", "radio", "checkbox", "select", "inputNumber", "switch"]),
  required: z.boolean().optional(),
  options: fieldOptionsSchema.optional().describe("radio、checkbox、select 类型必须提供非空选项"),
  placeholder: z.string().trim().max(300).optional(),
}).refine(field => !["radio", "checkbox", "select"].includes(field.type) || !!field.options?.length,
  "选择类字段必须提供选项");

const questionSchema = z.object({
  title: z.string().trim().min(1).max(100).describe("提问卡片标题，简要概括本次需要确认的内容"),
  question: z.string().trim().min(1).max(4000).describe("必填：问题或整组问题的说明；使用 fields 时也必须提供"),
  options: optionsSchema.optional()
    .describe("可枚举问题时必须提供 2–8 个对象选项 {value,label,description}：value 是稳定机器值，label 写「专业参数 + 通俗名称 +（推荐）」，description 说明适用场景、画面影响和取舍；「自行填写」由卡片自动追加，不要写进选项"),
  fields: z.array(fieldSchema).max(12)
    .refine(fields => new Set(fields.map(field => field.field)).size === fields.length, "字段名不能重复").optional()
    .describe("多个问题，每项一个问题；提供非空 fields 时不能同时提供顶层 options"),
  level: z.enum(["notice", "choice", "confirm", "blocking"]).optional()
    .describe("分级：notice 只告知不等待回答；choice 必须带 2–8 个选项和合法 defaultValue（取 options 中某个 value）用于预选推荐项与无人值守自动代答，缺省会被拒绝；confirm 使用卡片自带的确认/取消，不传 options；blocking 必须由人回答（缺省）"),
  requestId: z.string().trim().max(200).optional().describe("会话内唯一的请求标识；仅显式提供时用于重复提交去重"),
  defaultValue: z.string().trim().min(1).max(300).optional().describe("choice 级必填：必须出现在 options 里，用于推荐预选与无人值守自动代答；缺省或不在选项里会被拒绝并须修正重试；只用于推荐与预选，超时或界面不可用不构成用户授权"),
  freeText: z.boolean().optional().describe("开放式文本提问必须显式传 true（blocking 且没有 options/fields 时必填）；可枚举问题不要用开放式"),
  timeoutMs: z.number().int().positive().max(30 * 60 * 1000).optional().describe("回答等待上限，缺省取设置，最大 30 分钟"),
  timeoutBehavior: z.enum(["continue", "default", "reject", "skip"]).optional()
    .describe("超时行为；缺省按级别：notice=continue、choice=default、confirm=reject、blocking=skip；confirm 只能 reject，任何超时都不会变成用户授权"),
  impact: z.string().trim().min(1).max(2000).optional().describe("confirm 级别必填：一句话说明放行后的影响范围"),
}).refine(request => !request.fields?.length || request.options === undefined, "动态表单不能同时提供顶层选项")
  .refine(request => request.level !== "choice" || (!request.fields?.length && !!request.options), "choice 级必须提供顶层 options，不能省略或改用 fields")
  .refine(request => request.level !== "choice" || request.options === undefined || request.options.length >= 2, "choice 级至少需要 2 个选项")
  .refine(request => request.level !== "confirm" || request.options === undefined, "confirm 级使用卡片自带的确认/取消，不要传 options")
  .refine(request => request.level !== "confirm" || !request.fields?.length, "confirm 级不能使用 fields")
  .refine(request => request.level !== "confirm" || !!request.impact, "confirm 级提问必须提供 impact 说明放行影响")
  .refine(request => (request.level ?? "blocking") !== "blocking" || !!request.options?.length || !!request.fields?.length || request.freeText === true,
    "开放式 blocking 提问必须显式设置 freeText: true；可枚举问题请改用 choice 并提供 options")
  .refine(request => request.defaultValue === undefined || request.level === "choice", "defaultValue 只用于 choice 的推荐与预选")
  .refine(request => request.level !== "choice" || request.defaultValue !== undefined,
    "choice 级必须提供 defaultValue（取 options 中某个 value）；缺少默认项时无人值守无法可靠代答，请补充 defaultValue 后重试")
  .refine(request => request.level !== "choice" || request.defaultValue === undefined
    || request.options?.some(option => option.value === request.defaultValue), "choice 的默认值必须出现在选项里");

const plugin: ToolPlugin = {
  validateConfig(config) {
    if (Object.keys(config).length) throw new Error("提问器工具没有配置项");
    return {};
  },
  createTools({ question }) {
    if (!question) return [];
    return [{
      name: "askUser",
      label: "提问器",
      description: "需要用户补充信息或作出选择时调用。可枚举的问题使用 level: \"choice\"，在顶层 options 传 2–8 个 {value,label,description} 对象，且必须用 defaultValue 预选一个合法推荐项（取 options 中某个 value；缺省或不在选项里会被拒绝并须修正重试）；label 写清专业参数、通俗名称和可见「推荐」，description 写适用场景、画面影响和取舍。多个问题使用 fields。level 为 notice 时只广播告知、不等待回答；confirm 只使用卡片自带的确认/取消，不传 options，且必须给出 impact。开放式文本提问必须显式传 freeText: true。结果包含 answer，多问题还包含 values；用户跳过、取消、超时或界面不可用时返回 skipped: true / answered: false，不能当作授权。无人值守开启时：choice 的推荐项由服务端自动采用；用户未指定的创作或技术选择直接按推荐方案继续，不要用 confirm/blocking 等待人工确认；未获服务端自动授权的问题会返回 delegatedToAgent: true，这是运行时把决定交还主 Agent，不是用户确认也不是失败，请自行按最新有效要求决定并继续，不要停在等待用户回复。",
      promptSnippet: "一次询问一个或多个问题；跳过不代表阶段确认通过；无人值守下 delegatedToAgent 表示由主 Agent 自主决定并继续。",
      parameters: z.toJSONSchema(questionSchema, { io: "input", target: "draft-07" }),
      prepareArguments(args: unknown) {
        const parsed = questionSchema.safeParse(args);
        if (!parsed.success) throw new Error(formatToolArgumentIssues(parsed.error.issues, z.toJSONSchema(questionSchema, { io: "input", target: "draft-07" })));
        return args as never;
      },
      executionMode: "sequential",
      async execute(id, params, signal) {
        const result = await question.ask(id, questionSchema.parse(params), signal);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      },
    }];
  },
};

export default plugin;
