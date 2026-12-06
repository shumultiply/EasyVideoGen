import { createToolConfig } from "@easyvideogen/tools-scaffold";

await createToolConfig({
  name: "storyboard",
  displayName: "结构化分镜",
  description: "把 Agent 规划好的镜头写成分镜文本节点，校验场景、角色和道具引用后生成结构化 JSON 与可读分镜。",
  author: "EasyVideoGen",
  github: "https://github.com/shumultiply/EasyVideoGen",
  prompt: `创建分镜前先用画布读取工具确认场景、角色、道具节点 ID 真实存在，不根据名称猜测 ID。storyboardUpsert 会再次校验引用，缺失时整批拒绝并列出缺失 ID。
每个镜头写入一个文本节点：正文先给可读分镜，再附结构化的 \`\`\`json 代码块。景别与运镜必须使用工具枚举中的术语，不要自造词。
需要修改已有分镜时传入该文本节点的 nodeId；工具只改写正文，保留节点位置和连线。没有 nodeId 时创建新节点。不要用纯文本或直接改画布 JSON 代替本工具。
引用节点只校验存在性，不判断它是否真的适合当前镜头；场景、角色、道具的语义匹配仍由 Agent 根据画布内容核对。`,
  configRules: [],
}, import.meta.url);
