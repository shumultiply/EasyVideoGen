import type { Evidence, TargetEvidence } from "./collector";

// ACT: 服务端发布不做 HTML 渲染，只做字符级清洗，不依赖 markdownDom()/DOMPurify（两者要浏览器 DOM）。

const dangerousTags = /<(script|iframe|object|embed|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const dangerousHref = /\]\(\s*(?:javascript|data|vbscript|file):[^)\s]*\s*\)/gi;
// 外链补 rel：只处理裸写或已带属性的 <a>，不重写模型链接语法。
const anchorTag = /<a\b([^<>]*)>/gi;

export function sanitizeReport(markdown: string) {
  return markdown
    .replace(/```[\s\S]*?```/g, block => block.replace(dangerousTags, ""))
    .replace(dangerousTags, "")
    .replace(dangerousHref, "]")
    .replace(anchorTag, (tag, attributes: string) => {
      const clean = attributes.replace(/\s+rel\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
      return `<a${clean} rel="noopener noreferrer">`;
    });
}

const pad = (value: number) => String(value).padStart(2, "0");

function stamp(iso: string) {
  const date = new Date(iso);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function describe(target: TargetEvidence) {
  if (target.coverage === "failed") {
    const code = target.reason === "blocked" ? "需要登录" : target.reason === "network" ? "网络错误" : target.reason === "unsupported" ? "不支持的内容类型" : `HTTP ${target.statusCode}`;
    return `${target.id} 失败（${code}）`;
  }
  const change = target.changed === null ? "已建立基线" : target.changed ? "内容有变化" : "内容无变化";
  const truncated = target.coverage === "partial" ? "，正文截断" : "";
  const snippet = target.text ? `：${target.text.replace(/\s+/g, " ").slice(0, 60)}` : "";
  return `${target.id} 已采集（HTTP ${target.statusCode}，${change}${truncated}）${snippet}`;
}

export interface PublishHeaderInput {
  result: "success" | "partial" | "failed";
  evidence: Evidence;
  lastSuccessAt: string | null;
  /** 本次 tick 发现的中断区间（应用未运行） */
  gap: { from: string; to: string } | null;
  visibleTargets: number;
  totalTargets: number;
}

/** 报告头由宿主生成，模型看不到也改不了 */
export function reportHeader(input: PublishHeaderInput) {
  const parts = [
    `状态：${input.result}`,
    `覆盖：${input.evidence.targets.map(describe).join(" / ")}`,
    `采集时间：${stamp(input.evidence.collectedAt)}`,
    `上次成功：${input.lastSuccessAt ? stamp(input.lastSuccessAt) : "无"}`,
  ];
  if (input.visibleTargets < input.totalTargets) parts.push(`本轮模型看到 ${input.visibleTargets}/${input.totalTargets} 个目标`);
  if (input.gap) parts.push(`中断区间：${stamp(input.gap.from)}–${stamp(input.gap.to)}（应用未运行）`);
  return `> ${parts.join(" · ")}\n\n`;
}

export function composeReport(headerInput: PublishHeaderInput, body: string) {
  return `${reportHeader(headerInput)}${sanitizeReport(body).trim()}\n`;
}