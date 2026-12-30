import { createToolConfig } from "@easyvideogen/tools-scaffold";

await createToolConfig({
  name: "askUser",
  displayName: "提问器",
  description: "一次向用户提出一个或多个问题，支持回答或跳过本次提问。",
  author: "EasyVideoGen",
  github: "https://github.com/shumultiply/EasyVideoGen",
  prompt: `问题简短具体，相关问题合并提问。可枚举问题必须用 level: "choice" 并在顶层 options 传 2–8 个 {value,label,description} 对象，且必须用 defaultValue 预选一个合法推荐项（取 options 中某个 value；缺少 default 会被拒绝，须修正后重试）；不要只把选项写进问题正文。开放式问题必须显式传 freeText: true。confirm 由卡片提供确认/取消，不传 options。字段项不必都设为 required。
参数校验失败表示表单尚未生成，读取工具返回的错误，修正参数并重新调用 askUser；不要让用户排查技术错误，也不要把失败当作已回答、已跳过或已授权。
等待用户提交回答或明确跳过，不模拟答案，也不把没有操作当作已经跳过。返回 skipped: true 只表示用户跳过了本次提问；多问题的 values 只包含已提交的答案。普通模式补充信息被跳过或部分未回答时，可基于已有信息和合理假设继续；缺少不可推断的必要信息时说明具体限制。普通模式阶段确认被跳过时保留当前成果，暂停依赖该决定的后续制作，不自动通过该阶段，也不循环追问。跳过、取消或未回答都不表示同意或授权。无人值守模式不等待人工确认：有推荐项直接采用；普通阶段确认由主 Agent 完成自检后继续；运行时返回 delegatedToAgent: true 时表示把决定交还主 Agent，不是用户回答也不是失败，应按当前有效要求自行决定并继续；真实付费、权限和不可逆操作的放行仍由服务端门禁判断。不为可合理推断的细节反复中断工作。注意末尾必须要留一个其他的输入框来让用户能够补充信息。`,
  configRules: [],
  components: { askUser: "src/questionCard.vue" },
}, import.meta.url);
