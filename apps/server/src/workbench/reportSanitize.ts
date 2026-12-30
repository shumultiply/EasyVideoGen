/**
 * 报告清洗：先切分 fenced code 当成只读转移文本输出，再清洗正文里的危险标签与外链。
 * ACT: 围栏内是示例代码，按原字可见（只做 HTML 转移），不再按正文规则删除。
 */
const fencedBlock = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
const dangerousTags = /<(script|iframe|object|embed|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const dangerousHref = /\]\(\s*(?:javascript|data|vbscript|file):[^)\s]*\s*\)/gi;
const anchorTag = /<a\b([^<>]*)>/gi;

/** 围栏内只转义尖括号：原字可见但不能形成可执行 DOM。 */
export function escapeFencedCode(block: string) {
  return block.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function sanitizeBody(markdown: string) {
  return markdown
    .replace(dangerousTags, "")
    .replace(dangerousHref, "]")
    .replace(anchorTag, (_tag, attributes: string) => {
      const clean = attributes.replace(/\s+rel\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
      return `<a${clean} rel="noopener noreferrer">`;
    });
}

/** 分段清洗：围栏原字转移，正文走清洗；拼回后不残留可执行标签。 */
export function sanitizeReportWithFences(markdown: string) {
  return markdown
    .split(fencedBlock)
    .map(part => (fencedBlock.test(part) ? escapeFencedCode(part) : sanitizeBody(part)))
    .join("");
}
