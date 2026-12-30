import { isAbsolute, resolve } from "node:path";
import { fileContentHash } from "@/utils/media/contentHash";
import { normalizeMediaAssetPath, subjectAnchorIssues, type SubjectAnchor } from "@/agent/runtime/productionState";

export type { SubjectAnchor };

/**
 * 手动成片验收复用的人物锚点核对与结论文本判断工具。
 * 成片验收流程通过 `mediaSubjectAnchorReviewIssues` 核对入片素材的生成时/当前 active 人物锚点，
 * 通过 `noteContradictsPass` 与 `noteIsHollow` 判断逐项结论是否与整体通过矛盾、是否只写了空泛结论。
 */

export type ReviewableMediaType = "image" | "video" | "audio" | "subtitle";

export type ReviewCandidateReference = { kind: string; path: string; subjectId?: string };

export type MediaReviewCandidate = {
  mediaType: ReviewableMediaType;
  /** 人物主体声明：图片/视频候选必须显式给出（[]=确认无人物主体）；缺失声明按 fail-closed 拒绝。 */
  subjectIds?: string[];
  /** 生成时实际使用的人物身份锚点（请求快照 → 制作记录）；缺失且有人物主体时必须拒绝。 */
  subjectAnchors?: SubjectAnchor[];
  /** 生成时人物锚点文件的真实内容 hash；锚点内容被原地替换时旧候选失效。 */
  subjectAnchorHashes?: { path: string; hash: string }[];
  /** 当前画布 active 人物锚点（独立来源）；必须覆盖生成时锚点且版本/路径/节点一致。 */
  currentSubjectAnchors?: SubjectAnchor[];
  references?: ReviewCandidateReference[];
};

function isSafeWorkspacePath(path: string) {
  return Boolean(path) && !isAbsolute(path) && !/^[a-z][a-z\d+.-]*:/i.test(path)
    && !path.replaceAll("\\", "/").split("/").some(part => part === ".." || part === "");
}

function workspaceFile(cwd: string, path: string) {
  if (!isSafeWorkspacePath(path)) throw Object.assign(new Error(`素材路径必须是工作区相对路径：${path}`), { code: "AGENT_MEDIA_EVIDENCE_PATH" });
  return resolve(cwd, path);
}

function normalizedEvidencePath(path: string) {
  return path.trim().replaceAll("\\", "/").replace(/^\.?\//, "");
}

/**
 * 人物锚点的独立证据核对（实时读取当前画布 active 锚点后调用）：
 * - 图片/视频候选必须显式声明 subjectIds（[]=无人物主体；缺失声明 fail-closed）；
 * - 有人物主体时必须同时具备生成时 subjectAnchors、生成时锚点 hash、当前 active 锚点读取结果；
 * - 生成时与当前锚点的版本/路径/节点不一致、锚点文件内容变化都拒绝。
 */
export async function mediaSubjectAnchorReviewIssues(cwd: string, candidate: Pick<MediaReviewCandidate, "mediaType" | "subjectIds" | "subjectAnchors" | "subjectAnchorHashes" | "currentSubjectAnchors" | "references">): Promise<string[]> {
  if (candidate.mediaType !== "image" && candidate.mediaType !== "video") return [];
  const issues: string[] = [];
  if (candidate.subjectIds === undefined) {
    issues.push("候选缺少人物主体声明（subjectIds）：图片/视频候选必须显式声明主体列表，无人物主体须写 subjectIds: []；缺失声明按证据不足拒绝");
  }
  const anchors = candidate.subjectAnchors ?? [];
  // ACT: subjectIds=[] 表示“确认无人物主体”；若 references 仍绑定 subjectId 或存在生成时人物锚点，声明与证据矛盾，必须拒绝。
  if (Array.isArray(candidate.subjectIds) && candidate.subjectIds.length === 0) {
    const referencedSubjects = [...new Set((candidate.references ?? []).map(reference => reference.subjectId?.trim()).filter((value): value is string => Boolean(value)))];
    if (referencedSubjects.length) issues.push(`subjectIds=[] 声明无人物主体，但参考素材仍绑定人物主体：${referencedSubjects.join("、")}；请修正主体声明后重新生成`);
    if (anchors.length) issues.push(`subjectIds=[] 声明无人物主体，但生成时仍使用了人物锚点：${anchors.map(anchor => anchor.subjectId).join("、")}；声明与锚点证据矛盾`);
  }
  const required = subjectAnchorIssues({
    ...(candidate.subjectIds ? { subjectIds: candidate.subjectIds } : {}),
    ...(candidate.references ? { references: candidate.references } : {}),
    ...(anchors.length ? { subjectAnchors: anchors } : {}),
    ...(candidate.currentSubjectAnchors?.length ? { currentSubjectAnchors: candidate.currentSubjectAnchors } : {}),
  });
  issues.push(...required);
  if (!anchors.length) return [...new Set(issues)];
  // ACT: 锚点 hash 的路径登记时按平台归一化过大小写，比对也必须用同一把尺，不能拿原样路径查表。
  const anchorHashKey = (path: string) => normalizeMediaAssetPath(normalizedEvidencePath(path));
  const expected = new Map((candidate.subjectAnchorHashes ?? []).map(item => [anchorHashKey(item.path), item.hash]));
  if (!candidate.subjectAnchorHashes?.length) {
    issues.push("缺少生成时人物锚点内容 hash（subjectAnchorHashes），无法证明锚点文件未被替换");
  }
  for (const anchor of anchors) {
    const path = normalizedEvidencePath(anchor.path);
    const baseline = expected.get(anchorHashKey(path));
    if (!baseline) {
      issues.push(`生成时人物锚点缺少内容 hash：${anchor.path}`);
      continue;
    }
    const actual = await fileContentHash(workspaceFile(cwd, path)).catch(() => undefined);
    if (!actual) issues.push(`人物锚点文件缺失/不可读：${anchor.path}`);
    else if (actual !== baseline) issues.push(`人物锚点内容与生成时不一致：${anchor.path}；不能按被替换的锚点验收`);
  }
  return [...new Set(issues)];
}

const zhNegativeCoreTerms = [
  "不符合", "不一致", "不匹配", "不相同", "不同", "不符",
  "存在差异", "有差异", "差异", "差别", "区别", "偏差", "偏离", "不像", "不相似",
  "未通过", "没有通过", "不通过", "不合格", "不达标", "不合规", "不规范",
  "没有符合", "未符合", "未满足", "不满足", "没有达到", "未达到", "达不到",
  "失败", "错误", "异常", "缺陷", "违规", "违反", "有误", "不到位",
  "不准确", "不正确", "不完整", "不可接受", "不接受", "不合理",
  "无法判断", "无法确认", "无法核对", "无法确定", "不确定",
  "存在问题", "有问题", "问题未解决", "仍有问题", "问题依旧", "问题依然", "不对",
  // 同义改写：不能只认“不一致”而放过“有出入/不太一样/存在差距/未完全对应/略有变化”。
  "有出入", "不太一样", "不一样", "存在差距", "有差距", "有落差", "存在落差",
  "未完全对应", "不完全对应", "未对应", "不太对应", "略有变化", "略有偏差", "有偏差",
  "不完全一致", "不太一致", "稍有差异", "有瑕疵", "瑕疵", "不理想", "欠佳", "不够好",
  "对不上", "不太吻合", "不吻合", "走样", "有些出入", "存在出入", "差了一点", "相差较大", "相差",
  "不够像", "不太像", "不是同一个人", "变了一个人", "不太符合", "不够一致", "偏移", "明显偏移",
  "配色跑偏", "跑偏", "口型对不上", "台词对不上", "缺漏", "漏了一句", "漏掉", "多了一句", "缺失",
  "偏糊", "发灰", "曝光不足", "穿帮", "有点崩", "比例失调", "头身比例失调", "脸型变了", "颜色偏了",
  "有变化", "一定出入",
  "不完全匹配", "不太对", "差得远", "差点意思", "有点怪", "人物僵硬",
  "参考图没用上", "没有参考参考图", "毫无关系", "跑形", "一眼假", "显得假",
] as const;
/** “不应通过/不应判为合格”这类把否定落到通过结论上的说法；不把“不应出现字幕”这种约束描述当成矛盾。 */
const zhShouldNotPassPattern = "不应(?:该|当)?\\s*(?:判为|判定为|判作|被|视作|视为|作为|算作|算|认作|认定为|接受|通过|合格|交付|采用)";
const enNegativeCoreTerms = [
  "mismatch", "mismatches", "mismatched", "mismatching",
  "inconsistent", "inconsistency", "inconsistencies",
  "differs", "differ", "differed", "differing", "different", "difference", "differences",
  "does not match", "do not match", "did not match", "doesn't match", "don't match", "not matching", "not match",
  "fail", "fails", "failed", "failing", "failure", "failures",
  "violate", "violates", "violated", "violation", "violations",
  "non-compliant", "nonconforming", "non-conforming", "unacceptable", "incorrect", "wrong",
  "unsatisfactory", "unsatisfied",
  "cannot verify", "cannot confirm", "cannot determine", "can't verify", "can't confirm", "can't determine",
  "unable to verify", "unable to confirm", "unable to determine",
  "not verified", "not confirmed", "not consistent", "not compliant", "not acceptable",
  "looks off", "off-model", "not quite right", "deviates from the reference", "deviates from", "falls short of the reference", "falls short of",
  "falls short", "is off", "doesn't align with the reference", "does not align with the reference",
  "doesn't align with", "does not align with", "not aligned with", "compared to reference it is off",
  "doesn't look like the reference", "does not look like the reference", "looks different", "not the same person", "the face is off",
  "discrepancy", "discrepancies", "deviation", "deviations",
  "defect", "defects", "defective", "error", "errors", "problem", "problems", "issue", "issues",
  "missing audio", "missing video", "missing frame", "missing shot", "missing track", "missing sound",
  "audio missing", "audio is missing", "video missing", "video is missing",
] as const;

function escapeRegexLiteral(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const zhNegativeRegex = new RegExp(
  [...zhNegativeCoreTerms].sort((left, right) => right.length - left.length).map(escapeRegexLiteral).join("|") + `|${zhShouldNotPassPattern}`,
);
const enNegativeRegex = new RegExp(
  `\\b(?:${[...enNegativeCoreTerms].sort((left, right) => right.length - left.length).map(escapeRegexLiteral).join("|")})\\b`,
);

const zhNegativeTokenSource = `(?:${[...zhNegativeCoreTerms].sort((left, right) => right.length - left.length).map(escapeRegexLiteral).join("|")}|${zhShouldNotPassPattern})`;
const zhNegationPrefix = "(?:并无任何|并无|并没有|没有|没|无|未见|未发现|未看到|未出现|未发生|未遇到|不存在|不含|毫无|未曾|从未|未)";
const zhNegationFiller = "(?:(?:任何|明显|重大|严重|实质性|可见的?|出现|发生|看到|发现|遇到|存在|有|曾|过|观察到|的|得)\\s*)*";
const zhZero = "(?:0|零)(?:\\.0+)?";
const zhBenignPatterns = [
  // “无差异/未发现任何不符合/没有出现失败”等否定式排除；支持并列多个否定项。
  new RegExp(`${zhNegationPrefix}${zhNegationFiller}${zhNegativeTokenSource}(?:\\s*[、,，/和及与]\\s*${zhNegativeTokenSource})*`, "g"),
  /(?:任何|一次)?(?:失败|错误|异常|问题|差异|不同|不符合|不一致|缺陷)(?:都|也)?(?:没有|不存在|未出现|未发生)/g,
  /(?:失败|错误|异常|问题|差异|不同|不符合|不一致|缺陷)(?:项|之处)?\s*[：:]\s*无/g,
  /(?:并无|没有|没|无|未见|未发现|未出现|不存在|未发生)(?:任何|明显|重大|严重|实质性)?(?:问题|毛病|瑕疵)/g,
  // “失败次数为 0/异常率为 0/0 项不符合/不符合 0 项/零失败”等零计数说明。
  new RegExp(`(?:失败|错误|异常|不符合|不一致|未通过|没有通过|不通过|不合格|不达标|不合规|缺陷|违规|存在问题)(?:项数|项|次数|数量|数|率)?\\s*(?:为|是|=|：|:)?\\s*${zhZero}\\s*(?:项|个|处|次|%|％)?`, "g"),
  new RegExp(`(?:0|零)(?:\\.0+)?\\s*(?:项|个|处|次|%|％)?\\s*(?:失败|错误|异常|不符合|不一致|未通过|没有通过|不通过|不合格|不达标|不合规|缺陷|违规)`, "g"),
  /(?:没有|无|未|不见|不存在)(?:任何|明显)?(?:变化|偏移|走样|穿帮|缺失|漏|误差)/g,
];

const enNegToken = "(?:mismatch(?:es|ed|ing)?|differences?|different|differ(?:s|ed|ing)?|discrepanc(?:y|ies)|issues?|problems?|failures?|fails?|failed|failing|violations?|inconsisten(?:t|cy|encies)|deviations?|defects?|errors?|bugs?|divergen(?:ce|t))";
const enBenignPatterns = [
  new RegExp(`\\b(?:no|zero|without|never|not\\s+any|0)\\b[\\s\\w'-]{0,24}?\\b${enNegToken}\\b(?:\\s*(?:,|or|and|nor)\\s*(?:[\\w'-]+\\s+){0,2}${enNegToken}\\b)*`, "g"),
  /\b(?:no|without|zero)\b[\s\w'-]{0,24}?\bmissing\b/g,
  /\b(?:failure|error|defect|mismatch|issue|problem)-free\b/g,
  /\b(?:does|do|did|is|are|was|were|has|have)\s+not\s+(?:fail|failing|failed|mismatch(?:ed)?|differ|deviate|conflict|contradict)\b/g,
  /\bnot\s+(?:inconsistent|mismatched|different|differ|differs|wrong|incorrect|failing|failed|fail|missing|an?\s+(?:issue|problem|error|defect))\b/g,
  new RegExp(`\\b${enNegToken}\\s*(?:count|number|rate)?\\s*(?:is|are|=|:|was|were)?\\s*(?:0|zero)\\b`, "g"),
  new RegExp(`\\b(?:0|zero)\\s+${enNegToken}\\b`, "g"),
];

function stripBenignClaims(value: string) {
  let text = value.toLowerCase();
  for (const pattern of [...zhBenignPatterns, ...enBenignPatterns]) text = text.replace(pattern, " ");
  return text;
}

/**
 * 自由文本里出现明确否定结论时，不能同时把该条判定为 pass。
 * ACT: 中文“不同/存在差异/不像/不应判为通过”和英文 mismatch/differs/inconsistent/fail 等统一按否定处理；
 * 先排除“无差异/未发现不符合/失败次数为 0/缺少字幕符合禁止字幕要求”等合法通过表述，避免误杀。
 */
export function noteContradictsPass(value: string | undefined) {
  if (!value?.trim()) return false;
  const text = stripBenignClaims(value);
  return zhNegativeRegex.test(text) || enNegativeRegex.test(text);
}

const zhHollowNoteTokens = new Set([
  "已核对", "核对", "核对完成", "核对完毕", "已检查", "检查", "检查完成", "已确认", "确认", "已审核", "审核", "已核验", "核验",
  "已查看", "已读", "已阅读", "看过", "已看", "通过", "合格", "正常", "没问题", "无问题", "无异常", "无异常情况",
  "好", "可以", "是", "已完成", "完成",
]);
const enHollowNoteTokens = new Set([
  "pass", "passed", "ok", "okay", "yes", "good", "fine", "done", "checked", "verified", "reviewed", "approve", "approved", "acceptable",
  "clean", "success", "succeeded", "all good", "looks good", "looks fine", "no issue", "no issues", "no problem", "no problems", "no error", "no errors",
]);
const hollowNoteTokenPatterns = [/^[cf]\d+$/, /^已(?:核对|检查|确认|审核|核验|查看)(?:过|完|完毕|完成)?$/];

/** 只写“已核对/已检查/pass/OK”这类没有具体核对事实的 note 不能作为逐项结论。 */
export function noteIsHollow(value: string | undefined) {
  if (!value?.trim()) return true;
  const tokens = value
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, " ")
    .split(/[\s,，、;；。.!！?？:：/|]+/)
    .map(token => token.replace(/^[-*•]+|[-*•]+$/g, ""))
    .filter(Boolean);
  if (!tokens.length) return true;
  return tokens.every(token => zhHollowNoteTokens.has(token) || enHollowNoteTokens.has(token) || hollowNoteTokenPatterns.some(pattern => pattern.test(token)));
}
