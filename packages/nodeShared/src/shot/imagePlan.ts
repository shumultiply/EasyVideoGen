import { z } from "zod";
import { actionActiveAt, subjectIdentityIssues, type ShotIr, type ShotIrIssue } from "./shotIr.ts";
import { formatCameraAngle, formatColorGrade, formatLighting, formatOptics } from "./dialects/shared.ts";

/**
 * ImagePlan：静态画面的最小客观合同。
 *
 * 它只描述一张图能验证的事实（身份、站位与朝向、左右手、持物、接触、光向、产品参考、
 * 必现/禁现元素），不复制视频的运镜、节拍和时长。关键帧应以视频 ShotIR 的 t=0 拍为来源，
 * 用 imagePlanFromShotIr 派生，而不是另写一套互相冲突的状态。
 */
const nonEmpty = z.string().trim().min(1);
const hand = z.enum(["left", "right"]);

const imageSubject = z.strictObject({
  id: nonEmpty.describe("稳定主体 ID；可以直接写角色 characterId，或用业务主体 ID 并在 attributes 中登记角色身份"),
  name: nonEmpty,
  attributes: z.array(z.strictObject({ key: nonEmpty, value: nonEmpty }))
    .describe("主体属性 [{ key, value }]；人物身份写 { key: \"characterId\", value: \"<角色ID>\" }，不能把 characterId 写在主体顶层"),
});

const imageContact = z.strictObject({
  from: z.strictObject({ subjectId: nonEmpty, hand }),
  to: z.strictObject({ subjectId: nonEmpty, hand }),
  point: z.string().trim().min(1).optional(),
});

const imageEnvironment = z.strictObject({
  place: nonEmpty.describe("场所类型或地点"),
  description: nonEmpty.describe("可见的空间、材质与陈设"),
  crowd: z.array(z.strictObject({
    who: nonEmpty,
    doing: nonEmpty,
    interaction: z.string().trim().min(1).optional(),
  })).optional().describe("现场人群；只有剧本或用户明确要求时才写"),
}).optional().describe("静态画面的环境合同；与视频 ShotIR 的 environment 同源");

export const imagePlanSchema = z.strictObject({
  // ACT: 纯环境板/空场景没有人物主体，是合法合同；不能因为 subject 非空要求把空场景挡在门外。
  subject: z.array(imageSubject).default([]).describe("画面主体清单；数量、身份与外观以这里为准，每项 id 唯一；纯环境/空场景可以为空"),
  props: z.array(z.strictObject({
    id: nonEmpty,
    name: nonEmpty,
    holderId: z.string().trim().min(1).optional().describe("持有人 subject id；不写表示无人持有"),
    hand: z.enum(["left", "right", "both"]).optional().describe("持有人用哪只手拿；与 hands 冲突时以 hands 为准"),
    handAction: z.enum(["hold", "press", "touch", "support"]).optional()
      .describe("这只手与该道具的关系：hold=持/拿（缺省），press=压住，touch=触碰，support=托住；压纸写 press，不能编译成持别的东西"),
  })).optional().describe("关键道具账本：只登记需要锁定身份、数量或持手的道具，不要求把台灯、水杯等普通环境物件逐一登记；id 供 hands 引用，不写 id 的道具无法被手部状态引用"),
  hands: z.array(z.strictObject({
    subjectId: nonEmpty,
    left: z.string().trim().min(1).optional().describe("左手：free 或 props 里的道具 id"),
    right: z.string().trim().min(1).optional().describe("右手：free 或 props 里的道具 id"),
  })).optional().describe("每个主体的左右手状态；没有持物/接触时可省略"),
  contacts: z.array(imageContact).optional().describe("画面内发生的身体接触；参与接触的手必须是 free"),
  placement: z.array(z.strictObject({
    subjectId: nonEmpty,
    screen: z.enum(["left", "center", "right"]).describe("主体在画面中的左右位置"),
    depth: z.enum(["foreground", "midground", "background"]).optional(),
    facing: z.enum(["camera", "left", "right", "away"]).optional().describe("主体朝向；away=背向镜头"),
  })).optional().describe("主体的画面位置与朝向；产品类主体放在 props 里时也可在此登记屏幕位置"),
  environment: imageEnvironment,
  lightingDirection: z.enum(["front", "frontLeft", "left", "backLeft", "back", "backRight", "right", "frontRight", "top", "bottom"])
    .optional().describe("主光相对画面的方向"),
  product: z.strictObject({
    name: nonEmpty.describe("品牌/产品名称"),
    referencePath: z.string().trim().min(1).max(2048).optional().describe("已确认的官方产品图或用户参考图，工作区相对路径"),
    referenceConfirmed: z.boolean().optional().describe("该参考是否已经用户确认；未确认时不得据此声称外观已锁定"),
    genericLookAccepted: z.boolean().optional().describe("用户是否明确接受“通用示意外观”；未提供参考时必须为 true 才能生成"),
    genericDescription: z.string().trim().min(1).max(1000).optional().describe("用户接受通用示意外观时，允许出现的可见形态描述；不得借此虚构型号、参数或功能"),
    authorization: z.strictObject({
      requestId: nonEmpty.max(200).describe("调用 askUser 时使用的 requestId；提交入口会用同一 requestId 复核真实回答"),
      value: z.enum(["reference", "generic"]).describe("用户选择：reference=确认使用参考图，generic=接受通用示意外观"),
    }).optional().describe("真实用户确认记录；只有布尔值不足以证明授权"),
  }).optional().describe("品牌产品任务的最小外观合同；必须有用户确认记录，不能只依赖模型自填布尔值"),
  mustAppear: z.array(nonEmpty).max(64).optional().describe("必须出现的客观元素"),
  mustNotAppear: z.array(nonEmpty).max(64).optional().describe("不得出现的客观元素（如多余手指、第二支铅笔、水印）"),
});

export type ImagePlan = z.infer<typeof imagePlanSchema>;
export type ImagePlanValidation = { ok: boolean; issues: ShotIrIssue[]; value?: ImagePlan };

const freeHands = new Set(["free", "empty", "空", "空手", "未持物"]);

function isFree(value: string | undefined) {
  return !value || freeHands.has(value.toLowerCase());
}

function handState(plan: ImagePlan, subjectId: string, side: "left" | "right") {
  return plan.hands?.find(entry => entry.subjectId === subjectId)?.[side]?.trim();
}

// ACT: props.holderId/hand 是 hands 之外的另一种登记方式；hands 明确写了就以 hands 为准。
function propHand(plan: ImagePlan, subjectId: string, side: "left" | "right") {
  return (plan.props ?? []).find(prop => prop.holderId === subjectId && (prop.hand === side || prop.hand === "both"));
}

/** 确定性校验：只拦可以判定的引用与物理错误，不做审美判断。 */
export function validateImagePlan(value: unknown): ImagePlanValidation {
  const parsed = imagePlanSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map(issue => ({
        path: issue.path.join("."),
        code: String(issue.code),
        message: issue.message,
        severity: "error" as const,
      })),
    };
  }
  const plan = parsed.data;
  const issues: ShotIrIssue[] = [];
  const subjectIds = new Set<string>();
  for (const [index, subject] of plan.subject.entries()) {
    if (subjectIds.has(subject.id)) {
      issues.push({ path: `subject.${index}.id`, code: "subject_id_duplicate", message: `主体 id 重复：${subject.id}`, severity: "error" });
    }
    subjectIds.add(subject.id);
  }
  issues.push(...subjectIdentityIssues(plan.subject));
  const props = plan.props ?? [];
  const propIds = new Set<string>();
  for (const [index, prop] of props.entries()) {
    if (propIds.has(prop.id)) {
      issues.push({ path: `props.${index}.id`, code: "prop_id_duplicate", message: `道具 id 重复：${prop.id}`, severity: "error" });
    }
    propIds.add(prop.id);
    if (prop.holderId && !subjectIds.has(prop.holderId)) {
      issues.push({
        path: `props.${index}.holderId`, code: "prop_holder_unknown",
        message: `道具「${prop.name}」的持有人 ${prop.holderId} 不在 subject 列表`,
        severity: "error",
      });
    }
    if (prop.handAction && (!prop.holderId || !prop.hand)) {
      issues.push({
        path: `props.${index}.handAction`, code: "prop_hand_action_unknown",
        message: `道具「${prop.name}」写了手部动作，但缺少 holderId 或 hand；无法表达是哪只手在压/持/托`,
        severity: "error",
      });
    }
  }
  for (const [index, entry] of (plan.hands ?? []).entries()) {
    if (!subjectIds.has(entry.subjectId)) {
      issues.push({
        path: `hands.${index}.subjectId`, code: "hand_subject_unknown",
        message: `手部状态引用了未登记的主体 ${entry.subjectId}`,
        severity: "error",
      });
    }
    for (const [side, value] of [["left", entry.left], ["right", entry.right]] as const) {
      if (isFree(value) || propIds.has(value!)) continue;
      issues.push({
        path: `hands.${index}.${side}`, code: "hand_prop_unknown",
        message: `${entry.subjectId} 的${side === "left" ? "左" : "右"}手引用了未登记的道具 id：${value}`,
        severity: "error",
      });
    }
  }
  for (const [index, contact] of (plan.contacts ?? []).entries()) {
    for (const side of [contact.from, contact.to]) {
      if (!subjectIds.has(side.subjectId)) {
        issues.push({
          path: `contacts.${index}`, code: "contact_subject_unknown",
          message: `接触引用了未登记的主体 ${side.subjectId}`,
          severity: "error",
        });
        continue;
      }
      const value = handState(plan, side.subjectId, side.hand);
      const assigned = !value ? propHand(plan, side.subjectId, side.hand) : undefined;
      if (!value && !assigned) {
        issues.push({
          path: `contacts.${index}`, code: "contact_hand_unknown",
          message: `${side.subjectId} 参与接触的${side.hand === "left" ? "左" : "右"}手未登记状态；请在 hands 写 free 或道具 id`,
          severity: "error",
        });
        continue;
      }
      if (assigned) {
        issues.push({
          path: `contacts.${index}`, code: "contact_hand_busy",
          message: `${side.subjectId} 的${side.hand === "left" ? "左" : "右"}手已登记在「${assigned.name}」上，不能同时参与接触；请先换手、放下或改动作`,
          severity: "error",
        });
        continue;
      }
      if (value && !isFree(value)) {
        const propName = props.find(prop => prop.id === value)?.name ?? value;
        issues.push({
          path: `contacts.${index}`, code: "contact_hand_busy",
          message: `${side.subjectId} 的${side.hand === "left" ? "左" : "右"}手正在持「${propName}」，不能同时参与接触；请先换手、放下或改动作`,
          severity: "error",
        });
      }
    }
    // ACT: 与 ShotIR 使用同一规则：同一主体用左右手互握/拍手是合法接触；只有同一只手自己接触自己才矛盾。
    if (contact.from.subjectId === contact.to.subjectId && contact.from.hand === contact.to.hand) {
      issues.push({
        path: `contacts.${index}`, code: "contact_self_hand",
        message: `${subjectName(plan, contact.from.subjectId)} 的同一只手不能自我接触；拍手或双手互握请分别登记左右手`,
        severity: "error",
      });
    }
  }
  for (const [index, entry] of (plan.placement ?? []).entries()) {
    if (!subjectIds.has(entry.subjectId) && !propIds.has(entry.subjectId)) {
      issues.push({
        path: `placement.${index}.subjectId`, code: "placement_subject_unknown",
        message: `站位引用了未登记的 subject 或道具 id：${entry.subjectId}`,
        severity: "error",
      });
    }
  }
  if (plan.product) {
    const product = plan.product;
    // ACT: 授权以真实 askUser 记录为准；模型自填 referenceConfirmed/genericLookAccepted 不能单独放行。
    if (!product.authorization) {
      issues.push({
        path: "product.authorization", code: "product_authorization_missing",
        message: `品牌产品「${product.name}」缺少真实用户确认记录；请先用 askUser 让用户选择“使用参考图”或“接受通用示意外观”，再把 requestId 与用户选择写入 product.authorization，不能只填布尔值`,
        severity: "error",
      });
    } else if (product.authorization.value === "reference" && !product.referencePath) {
      issues.push({
        path: "product.authorization", code: "product_reference_missing",
        message: `品牌产品「${product.name}」的授权选择了参考图，但合同没有 referencePath；请提供真实参考或改选通用示意外观`,
        severity: "error",
      });
    }
    if (product.referenceConfirmed === true && !product.referencePath) {
      issues.push({
        path: "product.referenceConfirmed", code: "product_reference_missing",
        message: `品牌产品「${product.name}」声明参考已确认，但没有 referencePath；请补上真实参考路径或撤销该声明`,
        severity: "error",
      });
    }
  }
  return { ok: !issues.some(issue => issue.severity === "error"), issues, value: plan };
}

const lightingLabels = {
  front: "画面正前方", frontLeft: "画面左前方", left: "画面左侧", backLeft: "画面左后方",
  back: "画面后方", backRight: "画面右后方", right: "画面右侧", frontRight: "画面右前方",
  top: "画面顶部", bottom: "画面底部",
} as const;

const screenLabels = { left: "画面左侧", center: "画面中央", right: "画面右侧" } as const;
const depthLabels = { foreground: "前景", midground: "中景", background: "背景" } as const;
const facingLabels = { camera: "面向镜头", left: "朝向画面左侧", right: "朝向画面右侧", away: "背向镜头" } as const;
const handActionLabels = { hold: "持", press: "压住", touch: "触碰", support: "托住" } as const;
const handToken = /(左手|右手|双手|两只手|两手)(?!边|侧|旁)/;
const holdingVerb = /拿|握|持|捏|压|按|扶|托|举|抓|攥|端|捧|夹|拨|触摸|碰|放|提|拎|抱|拉|推|翻|写|画|递|接|拍|敲/;
const handNegation = /不|没|没有|别|勿|避免|禁止|不得|放下|松开|空出|空着/;

function subjectName(plan: ImagePlan, id: string) {
  return plan.subject.find(subject => subject.id === id)?.name ?? id;
}

function propName(plan: ImagePlan, id: string) {
  return (plan.props ?? []).find(prop => prop.id === id)?.name ?? id;
}

function handActionFor(plan: ImagePlan, subjectId: string, side: "left" | "right", propId: string) {
  const prop = (plan.props ?? []).find(item => item.id === propId);
  if (prop?.handAction && prop.holderId === subjectId && (prop.hand === side || prop.hand === "both" || !prop.hand)) {
    return handActionLabels[prop.handAction];
  }
  return handActionLabels.hold;
}

function handStateLabel(plan: ImagePlan, subjectId: string, side: "left" | "right", value: string | undefined) {
  if (!value) return "未登记";
  if (isFree(value)) return "空手";
  return `${handActionFor(plan, subjectId, side, value)}${propName(plan, value)}`;
}

function environmentLine(plan: ImagePlan) {
  const environment = plan.environment;
  if (!environment) return "";
  const description = environment.description.trim() === environment.place.trim() ? "" : `，${environment.description.trim()}`;
  const crowd = environment.crowd?.length
    ? `；现场人群：${environment.crowd.map(item => `${item.who}${item.doing}${item.interaction ? `，${item.interaction}` : ""}`).join("；")}`
    : "";
  return `环境：${environment.place.trim()}${description}${crowd}`;
}

function handLines(plan: ImagePlan) {
  const props = plan.props ?? [];
  const lines = (plan.hands ?? []).map(entry => {
    const left = handStateLabel(plan, entry.subjectId, "left", entry.left);
    const right = handStateLabel(plan, entry.subjectId, "right", entry.right);
    return `${subjectName(plan, entry.subjectId)} 左手${left}、右手${right}`;
  });
  const covered = new Set<string>();
  for (const entry of plan.hands ?? []) {
    for (const side of ["left", "right"] as const) {
      const value = entry[side]?.trim();
      if (value && !isFree(value)) covered.add(`${entry.subjectId}\u0000${side}\u0000${value}`);
    }
  }
  for (const prop of props) {
    if (!prop.holderId) continue;
    if (!prop.hand) {
      const entry = plan.hands?.find(item => item.subjectId === prop.holderId);
      // ACT: 逐拍明确登记了这只道具或双手都已明确时以逐拍为准；否则必须写出“持有，但持手未指定”。
      const covered = entry && (entry.left === prop.id || entry.right === prop.id);
      const bothDefined = entry?.left !== undefined && entry?.right !== undefined;
      if (!covered && !bothDefined) lines.push(`${subjectName(plan, prop.holderId)}持有${prop.name}（持手未指定）`);
      continue;
    }
    const sides = prop.hand === "both" ? ["left", "right"] as const : [prop.hand] as const;
    for (const side of sides) {
      if (covered.has(`${prop.holderId}\u0000${side}\u0000${prop.id}`)) continue;
      const entry = plan.hands?.find(item => item.subjectId === prop.holderId);
      // ACT: hands 明确写空手时以 hands 为准；只有未登记该手或该道具时才用 props 补一行。
      if (entry && (!entry[side] || isFree(entry[side]))) continue;
      lines.push(`${subjectName(plan, prop.holderId)}的${side === "left" ? "左" : "右"}手${handActionLabels[prop.handAction ?? "hold"]}${prop.name}`);
    }
  }
  return lines;
}

/** 检查补充与合同之间的明确冲突；只拦能判定的持手、道具与禁现项，不代替视觉验收。 */
export function validateImagePlanSupplement(plan: ImagePlan, supplement = ""): ShotIrIssue[] {
  const text = supplement.trim();
  if (!text) return [];
  const issues: ShotIrIssue[] = [];
  // ACT: 编译后的合同自带这些固定段落标题；若整段被当作下一次补充，会把旧手部/旧产品描述带回来。
  if (/^(?:画面主体|位置与朝向|环境|关键道具|手部状态|接触关系|光线方向|产品外观|必须出现|不得出现)：/m.test(text)) {
    issues.push({
      path: "prompt", code: "supplement_compiled_contract", severity: "error",
      message: "补充里出现上一次编译后的合同段落；请只写未进入合同的新补充，不能把旧合同整段重复提交",
    });
  }
  const props = plan.props ?? [];
  const mustNotAppear = plan.mustNotAppear ?? [];
  for (const item of mustNotAppear) {
    if (!item.trim() || !text.includes(item.trim())) continue;
    // ACT: “没有水印/不要水印”与禁现项一致，不算冲突；“水印不出现”这类后置否定同样成立。
    // 只识别紧邻的否定词，避免把“不要水印但保留角标”之类长句整体当否定。
    const escapedItem = escapeRegExp(item);
    const beforeNegation = new RegExp(`(?:不要|不出现|没有|无|禁止|移除|删掉|去掉)[^。；;，,\\n]{0,8}${escapedItem}`).test(text);
    const afterNegation = new RegExp(`${escapedItem}[^。；;，,\\n]{0,8}(?:不出现|不存在|不要|没有|禁止|移除|删掉|去掉|不得出现)`).test(text);
    // ACT: 双重否定（“不是不出现水印”= 要求出现）不能被当成排除，否则会漏拦真正的冲突。
    const doubleNegative = /(?:不是|并非|并不是|不等于|不能算|不算)[^。；;，,\n]{0,6}(?:不要|不出现|没有|禁止|移除|删掉|去掉)/.test(text);
    const explicitlyExcluded = !doubleNegative && (beforeNegation || afterNegation);
    if (!explicitlyExcluded) {
      issues.push({
        path: "mustNotAppear", code: "supplement_forbidden_item", severity: "error",
        message: `补充写到了合同禁止出现的「${item}」；请删除该内容或先修改合同`,
      });
    }
  }
  for (const item of plan.mustAppear ?? []) {
    if (!item.trim()) continue;
    const escapedItem = escapeRegExp(item);
    const doubleNegative = /(?:不是|并非|并不是|不等于|不能算|不算)[^。；;，,\n]{0,6}(?:不要|不出现|没有|禁止|移除|删掉|去掉)/.test(text);
    const contradiction = !doubleNegative && (
      new RegExp(`(?:不要|不出现|没有|移除|删掉|去掉)[^。；;，,\n]{0,8}${escapedItem}`).test(text)
      || new RegExp(`${escapedItem}[^。；;，,\n]{0,8}(?:不出现|不存在|不要|没有|移除|删掉|去掉|不得出现)`).test(text));
    if (contradiction) {
      issues.push({
        path: "mustAppear", code: "supplement_missing_required_item", severity: "error",
        message: `补充要求去掉合同必须出现的「${item}」；两份内容冲突，请先统一再生成`,
      });
    }
  }
  for (const clause of text.split(/[。；;，,\n]/)) {
    if (!clause.trim() || handNegation.test(clause) || !holdingVerb.test(clause)) continue;
    const match = handToken.exec(clause);
    if (!match) continue;
    const observed: ("left" | "right")[] = match[1] === "左手" ? ["left"] : match[1] === "右手" ? ["right"] : ["left", "right"];
    const candidates = props.filter(prop => clause.includes(prop.name));
    if (!candidates.length) continue;
    candidates.sort((left, right) => right.name.length - left.name.length);
    if (candidates.length > 1 && candidates[1].name.length === candidates[0].name.length) continue;
    const prop = candidates[0];
    const prefixName = clause.slice(0, match.index).match(/([\u4e00-\u9fa5]{2,4}?)(?:的|用|把|以|将|就|又|再)?$/)?.[1];
    if (prefixName && !plan.subject.some(subject => subject.name === prefixName)) continue;
    const subjectMatches = plan.subject.filter(subject => clause.includes(subject.name));
    const subject = subjectMatches.length === 1 ? subjectMatches[0] : !subjectMatches.length && plan.subject.length === 1 ? plan.subject[0] : undefined;
    if (!subject) continue;
    const expected = new Set<"left" | "right">();
    for (const side of ["left", "right"] as const) {
      if (plan.hands?.find(entry => entry.subjectId === subject.id)?.[side]?.trim() === prop.id) expected.add(side);
    }
    if (prop.holderId === subject.id) {
      if (prop.hand === "left" || prop.hand === "both") expected.add("left");
      if (prop.hand === "right" || prop.hand === "both") expected.add("right");
    }
    if (!expected.size) continue;
    const missing = observed.filter(side => !expected.has(side));
    if (!missing.length) continue;
    const handText = observed.length === 2 ? "双手" : observed[0] === "left" ? "左手" : "右手";
    const expectedText = expected.size === 2 ? "左右手" : expected.has("left") ? "左手" : "右手";
    issues.push({
      path: "hands", code: "supplement_hand_conflict", severity: "error",
      message: `补充写「${subject.name}${handText}操作${prop.name}」，但合同记录${subject.name}只有${expectedText}涉及该道具；两份内容冲突，请先统一再生成`,
    });
  }
  // ACT: props 只锁定关键道具，不限制普通环境物件；补充里出现台灯、水杯、橡皮屑等细节不阻断，
  // 也不要求用户逐一登记。真正可判定的持手、禁现与旧合同重复仍由上面的检查拦截。
  return issues;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 把图片合同渲染成固定顺序的客观段落；调用方 prompt 只作为补充，按段落去重后追加。 */
export function compileImagePlan(plan: ImagePlan, supplement = ""): string {
  const conflicts = validateImagePlanSupplement(plan, supplement).filter(issue => issue.severity === "error");
  if (conflicts.length) throw new Error(`图片合同与补充冲突：${conflicts.map(issue => issue.message).join("；")}`);
  const subjects = plan.subject.map(subject => {
    const attributes = subject.attributes.map(({ key, value }) => `${key}=${value}`).join("，");
    return `${subject.name}${attributes ? `（${attributes}）` : ""}`;
  });
  const props = plan.props ?? [];
  const contactLines = (plan.contacts ?? []).map(contact =>
    `${subjectName(plan, contact.from.subjectId)} 的${contact.from.hand === "left" ? "左" : "右"}手接触 ${subjectName(plan, contact.to.subjectId)} 的${contact.to.hand === "left" ? "左" : "右"}手${contact.point ? `（${contact.point}）` : ""}`);
  const placementLines = (plan.placement ?? []).map(entry => {
    const name = plan.subject.find(subject => subject.id === entry.subjectId)?.name
      ?? props.find(prop => prop.id === entry.subjectId)?.name ?? entry.subjectId;
    return `${name} 位于${screenLabels[entry.screen]}${entry.depth ? `、${depthLabels[entry.depth]}` : ""}${entry.facing ? `，${facingLabels[entry.facing]}` : ""}`;
  });
  const hands = handLines(plan);
  // ACT: 参考图只有在用户明确选择 reference 时才作为“唯一外观依据”；
  // generic 选择（或未确认）不会因为合同里仍留着 referencePath 就继续使用未确认参考图。
  const product = plan.product;
  const productUsesReference = !!product?.referencePath
    && product.authorization?.value !== "generic"
    && (product.referenceConfirmed === true || product.authorization?.value === "reference");
  const productLine = product
    ? productUsesReference
      ? `产品外观：以参考图 ${product.referencePath} 为唯一外观依据，不改变机身轮廓、屏幕比例、支架与接口位置。`
      : `产品外观：按用户已接受的通用示意外观呈现${product.genericDescription ? `（${product.genericDescription}）` : ""}；不虚构型号、参数、认证或功能文字。`
    : "";
  const lines = [
    // ACT: 空场景没有主体，不能输出“画面主体：。主体数量……”这种空段落。
    subjects.length ? `画面主体：${subjects.join("；")}。主体数量与身份以本句为准，不增加未列出的可辨人物。` : "",
    placementLines.length ? `位置与朝向：${placementLines.join("；")}。` : "",
    environmentLine(plan),
    props.length ? `关键道具：${props.map(prop => prop.name).join("、")}；只锁定这些关键道具的身份、数量与持手，不限制环境中的普通物件与细节。` : "",
    hands.length ? `手部状态：${hands.join("；")}。` : "",
    contactLines.length ? `接触关系：${contactLines.join("；")}。` : "",
    plan.lightingDirection ? `光线方向：主光来自${lightingLabels[plan.lightingDirection]}，高光与阴影方向保持一致。` : "",
    productLine,
    plan.mustAppear?.length ? `必须出现：${plan.mustAppear.join("、")}。` : "",
    plan.mustNotAppear?.length ? `不得出现：${plan.mustNotAppear.join("、")}。` : "",
  ].filter(Boolean);
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const seen = new Set(lines.map(normalize));
  const extra = supplement
    .split(/\n{2,}/)
    .map(paragraph => paragraph.trim())
    .filter(paragraph => paragraph && !seen.has(normalize(paragraph)));
  return [...lines, ...extra].join("\n\n");
}

// ACT: 目标时间不在任何节拍内时返回空，不回退到第一拍。节拍间隙或首拍从 2s 开始时，
// 未来拍的 description/hands/contacts 都不是 t=0 已经成立的状态，不能写进首帧。
function initialBeat(ir: ShotIr, seconds: number): { beat: ShotIr["timeline"]["beats"][number] | undefined; index: number } {
  const beats = [...ir.timeline.beats].sort((left, right) => left.startSeconds - right.startSeconds);
  const index = beats.findIndex(item => seconds >= item.startSeconds && seconds < item.endSeconds);
  return index >= 0 ? { beat: beats[index], index } : { beat: undefined, index: -1 };
}

function placementFromShotIr(ir: ShotIr, subject: ImagePlan["subject"][number]) {
  const text = ir.consistencyAnchors.map(anchor => anchor.description).join("\n");
  const escaped = escapeRegExp(subject.name);
  const screen = new RegExp(`${escaped}[^。；\\n画面]{0,12}画面(左|中|右)(?:侧|边|央|方)?`).exec(text)?.[1];
  // ACT: placement.screen 是必填项；只在锚点明确写到画面左右/中央时才派生，避免造一个猜出来的位置。
  if (!screen) return undefined;
  const depth = new RegExp(`${escaped}[^。；\\n]{0,12}(前景|中景|背景)`).exec(text)?.[1];
  const facing = new RegExp(`${escaped}[^。；\\n]{0,12}(背向镜头|背对镜头|面向镜头|朝向画面左侧|朝向画面右侧)`).exec(text)?.[1];
  return {
    subjectId: subject.id,
    screen: screen === "左" ? "left" as const : screen === "右" ? "right" as const : "center" as const,
    ...(depth === "前景" ? { depth: "foreground" as const } : depth === "中景" ? { depth: "midground" as const } : depth === "背景" ? { depth: "background" as const } : {}),
    ...(facing === "背向镜头" || facing === "背对镜头" ? { facing: "away" as const }
      : facing === "面向镜头" ? { facing: "camera" as const }
      : facing === "朝向画面左侧" ? { facing: "left" as const }
      : facing === "朝向画面右侧" ? { facing: "right" as const } : {}),
  };
}

function derivedHandAction(ir: ShotIr, beat: ShotIr["timeline"]["beats"][number] | undefined, propNameValue: string, seconds: number) {
  // ACT: 只取 t=该时刻已经成立的动作。仅属于首拍、但 startSeconds 在拍内较晚的“压住纸张”
  // 不能提前写进 t=0 的关键帧；没有开始时间的动作也无法证明此刻已发生。
  const texts: string[] = beat?.description ? [beat.description] : [];
  for (const action of ir.action) {
    if (actionActiveAt(action, seconds)) texts.push(action.description);
  }
  const text = texts.filter(Boolean).join("\n");
  if (!text.includes(propNameValue)) return undefined;
  if (new RegExp(`(?:压住|按住|压着|按着)[^。；;，,\\n]{0,8}${escapeRegExp(propNameValue)}`).test(text)
    || new RegExp(`${escapeRegExp(propNameValue)}[^。；;，,\\n]{0,8}(?:压住|按住|压着|按着)`).test(text)) return "press" as const;
  if (new RegExp(`(?:托住|托着|扶着|扶住)[^。；;，,\\n]{0,8}${escapeRegExp(propNameValue)}`).test(text)) return "support" as const;
  if (new RegExp(`(?:触碰|摸着)[^。；;，,\\n]{0,8}${escapeRegExp(propNameValue)}`).test(text)) return "touch" as const;
  return undefined;
}

/**
 * 首帧静态方向：景别、机位角度、光学、光质/色温/调色、微细节与首拍姿态。
 * ImagePlan 不扩字段，这张补充由图片提交入口合并进 supplement；只有首拍动作进入，后续拍不得提前到 t=0。
 */
export function formatFirstFrameStatic(ir: ShotIr, seconds = 0): string {
  const initial = initialBeat(ir, seconds);
  const beat = initial.beat;
  const actions = beat
    ? ir.action
      .filter(action => actionActiveAt(action, seconds))
      .map(action => action.description.trim())
      .filter(description => description && description !== beat.description.trim())
    : [];
  const lighting = formatLighting(ir).replace(/^光线：/, "");
  return [
    `景别与机位：${formatCameraAngle(ir)}`,
    `光学：${formatOptics(ir, { focalLength: true })}`,
    `光线与调色：${lighting}；${formatColorGrade(ir)}`,
    ...(ir.microDetail.length ? [`微细节：${ir.microDetail.join("，")}`] : []),
    ...(beat?.description ? [`首拍姿态：${beat.description}`] : []),
    ...(actions.length ? [`首拍动作：${actions.join("；")}`] : []),
  ].join("\n");
}

/** 从视频 ShotIR 的某一拍派生关键帧合同，保证首帧和视频初始状态同源。 */
export function imagePlanFromShotIr(ir: ShotIr, seconds = 0): ImagePlan {
  const initial = initialBeat(ir, seconds);
  const beat = initial.beat;
  const placement = ir.subject.flatMap(subject => {
    const derived = placementFromShotIr(ir, subject);
    return derived ? [derived] : [];
  });
  const props = ir.props?.map(prop => {
    let holderId = prop.holderId;
    let hand = prop.hand;
    // ACT: 本拍 hands 优先于全局 holderId/hand。首拍明确写空手（free）时，不能继承“整镜头持纸”的全局登记；
    // 只登记了部分主体时（本拍没提到该道具）仍沿用全局，这是数据缺失时的已知上限。
    const sides = (beat?.hands ?? []).flatMap(entry => (["left", "right"] as const).flatMap(side =>
      entry[side]?.trim() === prop.id ? [{ subjectId: entry.subjectId, side }] : []));
    const beatEntry = prop.holderId ? beat?.hands?.find(entry => entry.subjectId === prop.holderId) : undefined;
    if (sides.length) {
      const subjects = [...new Set(sides.map(item => item.subjectId))];
      if (subjects.length === 1) {
        holderId = subjects[0];
        hand = sides.length === 2 ? "both" : sides[0].side;
      }
    } else if (beatEntry && prop.hand) {
      // ACT: ShotIR 里未登记的手是“未知”，不是“空手”。只移除本拍明确写成 non-free 的手；
      // 未登记的手沿用全局持物，否则“首拍只登记右手空手、左手持水杯”会误删左手的真实持物。
      const globalSides: ("left" | "right")[] = prop.hand === "both" ? ["left", "right"] : [prop.hand];
      const unknownSides = globalSides.filter(side => beatEntry[side] === undefined);
      if (!unknownSides.length) {
        holderId = undefined;
        hand = undefined;
      } else {
        hand = unknownSides.length === 1 ? unknownSides[0] : "both";
      }
    }
    const handAction = holderId && hand ? derivedHandAction(ir, beat, prop.name, seconds) : undefined;
    // ACT: 必须先把原 holderId/hand 摘掉再按本拍状态重建；直接展开 prop 会把被本拍否决的全局值带回来。
    const { holderId: _globalHolder, hand: _globalHand, ...rest } = prop;
    return { ...rest, ...(holderId ? { holderId } : {}), ...(hand ? { hand } : {}), ...(handAction ? { handAction } : {}) };
  });
  return {
    subject: ir.subject,
    ...(props?.length ? { props } : {}),
    ...(ir.environment ? {
      environment: {
        place: ir.environment.place,
        description: ir.environment.description,
        ...(ir.environment.crowd?.length ? { crowd: ir.environment.crowd } : {}),
      },
    } : {}),
    ...(placement.length ? { placement } : {}),
    ...(beat?.hands?.length ? { hands: beat.hands } : {}),
    ...(beat?.contacts?.length ? { contacts: beat.contacts } : {}),
    lightingDirection: ir.lighting.direction,
  };
}

const comparisonFreeHands = new Set(["free", "empty", "空", "空手", "未持物"]);

function normalizeHandValue(value: string | undefined) {
  const text = value?.trim();
  if (!text) return undefined;
  return comparisonFreeHands.has(text.toLowerCase()) ? "free" : text;
}

/**
 * ACT: 首帧过期核对只比较静态画面事实。字段顺序、缺省的可选字段、冗余的同值 characterId 属性
 * 与授权确认状态都不改变画面；人物属性、环境、站位、手部、道具与必现/禁现要求仍逐项比较。
 */
function normalizedImagePlanForComparison(plan: ImagePlan) {
  const subject = [...plan.subject].map(entry => {
    const seen = new Set<string>();
    const attributes = entry.attributes
      .filter(attribute => !(attribute.key === "characterId" && attribute.value === entry.id))
      .map(attribute => ({ key: attribute.key, value: attribute.value }))
      .filter(attribute => {
        const key = `${attribute.key}\u0000${attribute.value}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((left, right) => `${left.key}\u0000${left.value}`.localeCompare(`${right.key}\u0000${right.value}`));
    return { id: entry.id, name: entry.name, attributes };
  }).sort((left, right) => left.id.localeCompare(right.id));

  const props = (plan.props ?? []).map(prop => {
    const hasHand = Boolean(prop.holderId) && Boolean(prop.hand);
    return {
      id: prop.id,
      name: prop.name,
      ...(prop.holderId ? { holderId: prop.holderId } : {}),
      ...(prop.hand ? { hand: prop.hand } : {}),
      ...(hasHand ? { handAction: prop.handAction ?? "hold" } : prop.handAction ? { handAction: prop.handAction } : {}),
    };
  }).sort((left, right) => left.id.localeCompare(right.id));

  const environment = plan.environment
    ? {
      place: plan.environment.place,
      description: plan.environment.description,
      crowd: [...(plan.environment.crowd ?? [])].map(crowd => ({
        who: crowd.who,
        doing: crowd.doing,
        ...(crowd.interaction ? { interaction: crowd.interaction } : {}),
      })).sort((left, right) => `${left.who}\u0000${left.doing}`.localeCompare(`${right.who}\u0000${right.doing}`)),
    }
    : undefined;

  const placement = [...(plan.placement ?? [])].map(entry => ({
    subjectId: entry.subjectId,
    screen: entry.screen,
    ...(entry.depth ? { depth: entry.depth } : {}),
    ...(entry.facing ? { facing: entry.facing } : {}),
  })).sort((left, right) => left.subjectId.localeCompare(right.subjectId));

  const hands = [...(plan.hands ?? [])].map(entry => ({
    subjectId: entry.subjectId,
    ...(normalizeHandValue(entry.left) ? { left: normalizeHandValue(entry.left) } : {}),
    ...(normalizeHandValue(entry.right) ? { right: normalizeHandValue(entry.right) } : {}),
  })).sort((left, right) => left.subjectId.localeCompare(right.subjectId));

  const contacts = [...(plan.contacts ?? [])].map(entry => ({
    from: entry.from,
    to: entry.to,
    ...(entry.point ? { point: entry.point } : {}),
  })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

  const product = plan.product
    ? (() => {
      const { authorization: _authorization, referenceConfirmed: _referenceConfirmed, genericLookAccepted: _genericLookAccepted, ...rest } = plan.product;
      return rest;
    })()
    : undefined;

  return {
    subject,
    props,
    environment,
    placement,
    hands,
    contacts,
    lightingDirection: plan.lightingDirection,
    product,
    mustAppear: [...(plan.mustAppear ?? [])].sort(),
    mustNotAppear: [...(plan.mustNotAppear ?? [])].sort(),
  };
}

/** 静态画面差异的字段名；空数组表示两份计划描述同一静态画面。 */
export function imagePlanContentDifferences(left: ImagePlan, right: ImagePlan): string[] {
  const labels: [keyof ReturnType<typeof normalizedImagePlanForComparison>, string][] = [
    ["subject", "人物属性"],
    ["props", "道具"],
    ["environment", "环境"],
    ["placement", "站位"],
    ["hands", "手部状态"],
    ["contacts", "接触关系"],
    ["lightingDirection", "光线方向"],
    ["product", "产品外观"],
    ["mustAppear", "必现要求"],
    ["mustNotAppear", "禁现要求"],
  ];
  const normalizedLeft = normalizedImagePlanForComparison(left);
  const normalizedRight = normalizedImagePlanForComparison(right);
  return labels
    .filter(([key]) => JSON.stringify(normalizedLeft[key]) !== JSON.stringify(normalizedRight[key]))
    .map(([, label]) => label);
}
