import type { Evidence, TargetEvidence } from "./collector";
import { sanitizeReportWithFences } from "./reportSanitize";
import { formatReportTime } from "./reportClock";

// ACT: 服务端发布不做 HTML 渲染，只做字符级清洗，不依赖 markdownDom()/DOMPurify（两者要浏览器 DOM）。

export function sanitizeReport(markdown: string) {
  // ACT: 围栏内是示例代码，按只读转移文本输出；正文仍做标签与链接清洗。
  return sanitizeReportWithFences(markdown);
}

// ACT: 报告时间按项目时区（缺省 Asia/Shanghai）格式化并显示偏移，同一时刻在不同宿主时区一致。
function stamp(iso: string) {
  return formatReportTime(iso);
}

function describe(target: TargetEvidence) {
  if (target.coverage === "failed") {
    const code = target.reason === "blocked"
      ? (target.statusCode === 401 || target.statusCode === 403 ? "平台拒绝访问（需要登录/授权或浏览器会话）" : "需要登录")
      : target.reason === "network" ? "网络错误" : target.reason === "unsupported" ? "不支持的内容类型" : `HTTP ${target.statusCode}`;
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