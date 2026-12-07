import type { Evidence, TargetEvidence } from "./collector";
import type { WorkbenchTask } from "./types";

// ACT: 报告阶段模型不挂任何工具，只拿任务定义、最近报告摘要和本轮证据；一切网络与文件动作都在宿主完成。

export const reportSystemPrompt = `你是 EasyVideoGen 工作台的网页监控报告员。

规则：
1. 只根据给出的目标列表、本轮证据和历史报告摘要写报告，不编造未采集到的内容。
2. 判定「有没有变化」只能依据证据里的 changed 字段：true 表示与上次基线不同，false 表示相同，null 表示本轮刚建立基线。
3. 失败的目标要如实写明失败原因和 HTTP 状态码，不推测页面内容。
4. 没有变化的章节要简短；有变化时重点说明当前正文里值得注意的内容。
5. 中文输出 Markdown，使用二级标题分节，总长不超过 800 字。不要输出一级标题，不要在开头加状态说明（宿主会自动补）。
6. 提到网址时用 <链接> 或链接文字包起来，不要让它紧挨中文全角标点，否则渲染器会把后面的标点吞进链接。`;

const summaryLength = 500;

export function summarizeReport(markdown: string) {
  const plain = markdown
    .replace(/^>.*$/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > summaryLength ? `${plain.slice(0, summaryLength)}…` : plain;
}

function describeTarget(target: TargetEvidence) {
  if (target.coverage === "failed") return `- ${target.id} ${target.url}：采集失败（${target.reason}，HTTP ${target.statusCode ?? "无"}）`;
  const state = target.changed === null ? "已建立基线" : target.changed ? "内容有变化" : "内容无变化";
  return `- ${target.id} ${target.url}：${state}（HTTP ${target.statusCode}）`;
}

/**
 * 上下文裁剪：evidence 超过 64 KB 时按完整 target 条目裁剪。
 * 返回裁剪后的证据以及模型实际看到的正文，保证报告只描述看到的范围。
 */
export function buildReportContext(task: WorkbenchTask, evidence: Evidence, history: string[], maxBytes = 64 * 1024) {
  const header = [
    `任务：${task.title}`,
    `目标：\n${task.targets.map(target => `- ${target.id} ${target.url}`).join("\n")}`,
    `关注模式：网页正文变化`,
    evidence.collectedAt ? `采集时间：${evidence.collectedAt}` : "",
  ].filter(Boolean).join("\n\n");
  const summary = `本轮采集结果：\n${evidence.targets.map(describeTarget).join("\n")}`;
  const historyBlock = history.length ? `最近报告摘要：\n${history.map((item, index) => `[第 ${index + 1} 新] ${item}`).join("\n")}` : "";
  const baseBytes = Buffer.byteLength([header, summary, historyBlock].join("\n\n"));
  let budget = maxBytes - baseBytes;
  const kept: TargetEvidence[] = [];
  for (const target of evidence.targets) {
    const size = Buffer.byteLength(target.text);
    // ACT: 只按完整条目裁剪，不把单个目标的正文切一半塞给模型；上限=预算内能放下几个目标。
    if (size > budget) continue;
    budget -= size;
    kept.push(target);
  }
  const body = kept.map(target => `### ${target.id} ${target.url}\n${target.text}`).join("\n\n");
  return {
    prompt: [header, summary, historyBlock, body].filter(Boolean).join("\n\n"),
    visibleTargets: kept.map(target => target.id),
    omittedTargets: evidence.targets.filter(target => !kept.includes(target)).map(target => target.id),
  };
}