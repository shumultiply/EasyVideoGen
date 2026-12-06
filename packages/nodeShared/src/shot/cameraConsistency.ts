import type { ShotIr, ShotIrIssue } from "./shotIr.ts";

export type ShotCameraEvidence = { source: string; text: string };

type Azimuth = "front" | "leftFront" | "rightFront" | "left" | "right" | "leftBack" | "rightBack" | "back" | "sideFront" | "sideBack" | "side";
type Pitch = "up" | "level" | "down";
type Height = "ground" | "low" | "eyeLevel" | "high" | "overhead";

const azimuthLabels: Record<number, string> = {
  0: "正面", 45: "右前", 90: "右侧", 135: "右后", 180: "背面", 225: "左后", 270: "左侧", 315: "左前",
};
const pitchLabels: Record<number, string> = { [-30]: "仰视", 0: "平视", 30: "俯视" };
const heightLabels: Record<string, string> = { ground: "地面机位", low: "低机位", eyeLevel: "视线高度", high: "高机位", overhead: "顶视" };
const azimuthValueLabels: Record<Azimuth, string> = {
  front: "正面", leftFront: "左前", rightFront: "右前", left: "左侧", right: "右侧",
  leftBack: "左后", rightBack: "右后", back: "背面", sideFront: "侧前方", sideBack: "侧后方", side: "侧面",
};
const pitchValueLabels: Record<Pitch, string> = { up: "仰视", level: "平视", down: "俯视" };

function planAzimuth(value: number): Azimuth {
  if (value === 0) return "front";
  if (value === 45) return "rightFront";
  if (value === 90) return "right";
  if (value === 135) return "rightBack";
  if (value === 180) return "back";
  if (value === 225) return "leftBack";
  if (value === 270) return "left";
  return "leftFront";
}

function planPitch(value: number): Pitch { return value < 0 ? "up" : value > 0 ? "down" : "level"; }

function planHeight(value: string): Height {
  if (value === "ground" || value === "low" || value === "high" || value === "overhead") return value;
  return "eyeLevel";
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ACT: 只把真正的镜头描述当证据。“学习机位于”里的“机位”是“学习机/位于”的跨界子串，
// 不能算镜头词；跟随“于/置/点”的“机位”一律不认，避免普通物品描述被误判成机位。
function cameraSegments(text: string) {
  return text.split(/[。；;\n]/).filter(segment => /机位(?![于置点])|镜头|视角|拍摄|构图|俯拍|仰拍|俯视|仰视|平视|顶视/.test(segment));
}

// ACT: 同句可以同时写多个机位变化（例如“先俯拍再平视”）；互斥 else if 会只留下第一个。
// 这里逐项收录，冲突判断按集合进行；更窄的复合词先匹配，避免“左后四分之三”再被“左侧”重复归类。
function cameraFromText(text: string) {
  const azimuths = new Set<Azimuth>();
  const pitches = new Set<Pitch>();
  const heights = new Set<Height>();
  // ACT: “人物从左侧走到镜头前”描述的是走位，不是机位方位。左右方位必须有“机位/视角/拍摄/构图”
  // 或真正带镜头动作的“镜头…”作上下文，不能只凭句子出现过“镜头”就取最近的“左侧”。
  const cameraContext = /机位|摄像机|摄影机|视角|拍摄角度|构图|(?:左|右)侧[^。；\n]{0,4}(?:拍摄|取景|拍)|镜头(?:在|位于|处于|朝|向|往|移|推|拉|摇|跟|升|降|环)/;
  for (const segment of cameraSegments(text)) {
    // ACT: “不要仰拍”是否定约束，不能当成仰拍证据；含否定的整段不提取，宁缺检也不误拦。
    if (/不|避免|禁止|不得|勿/.test(segment)) continue;
    // ACT: 方位只认镜头语境里的方向，排除“画面右侧”这类主体构图描述。
    if (/左后四分之三|左后/.test(segment)) azimuths.add("leftBack");
    if (/右后四分之三|右后/.test(segment)) azimuths.add("rightBack");
    if (/左前四分之三|左前/.test(segment)) azimuths.add("leftFront");
    if (/右前四分之三|右前/.test(segment)) azimuths.add("rightFront");
    if (/侧前方/.test(segment)) azimuths.add("sideFront");
    if (/侧后方/.test(segment)) azimuths.add("sideBack");
    if (/正面/.test(segment)) azimuths.add("front");
    if (/背面/.test(segment)) azimuths.add("back");
    if (/左侧面/.test(segment)) azimuths.add("left");
    if (/右侧面/.test(segment)) azimuths.add("right");
    if (/侧面/.test(segment)) azimuths.add("side");
    if (cameraContext.test(segment)) {
      if (/(?<!画面)左侧/.test(segment)) azimuths.add("left");
      if (/(?<!画面)右侧/.test(segment)) azimuths.add("right");
    }
    if (/仰视|仰拍|向上仰|向上拍/.test(segment)) pitches.add("up");
    if (/俯视|俯拍|向下俯|向下拍|俯约/.test(segment)) pitches.add("down");
    if (/平视|水平视角/.test(segment)) pitches.add("level");
    if (/地面机位|贴地机位/.test(segment)) heights.add("ground");
    if (/低机位|低位机位/.test(segment)) heights.add("low");
    if (/高机位|高位机位/.test(segment)) heights.add("high");
    if (/视线高度|眼平|眼高/.test(segment)) heights.add("eyeLevel");
    if (/顶视|顶部机位/.test(segment)) heights.add("overhead");
  }
  return { azimuths, pitches, heights };
}

function azimuthConflict(left: Azimuth, right: Azimuth) {
  if (left === right || left === "side" || right === "side") return false;
  if (left === "sideFront") return right === "back" || right === "leftBack" || right === "rightBack";
  if (right === "sideFront") return left === "back" || left === "leftBack" || left === "rightBack";
  if (left === "sideBack") return right === "front" || right === "leftFront" || right === "rightFront";
  if (right === "sideBack") return left === "front" || left === "leftFront" || left === "rightFront";
  return true;
}

// ACT: 按一整组观察值判定，而不是逐值报错：只要有一个值与计划兼容，就视为运镜过程或复合描述；
// 全部不兼容时，单一明确值仍为 error，多个不同值降为 warning，避免“正面→右侧”“先俯拍再平视”被硬阻断。
function conflictLevel<T>(values: T[], conflicts: (value: T) => boolean): "none" | "error" | "warning" {
  if (!values.length || values.some(value => !conflicts(value))) return "none";
  return values.length === 1 ? "error" : "warning";
}

function positionFor(text: string, name: string) {
  const escaped = escapeRegExp(name);
  const before = new RegExp(`${escaped}(?:始终|一直)?(?:在|位于|站在|坐在|处于)?[^。；\\n画面]{0,12}画面(左|右)(?:侧|边|方)`);
  const after = new RegExp(`画面(左|右)(?:侧|边|方)[^。；\\n画面]{0,12}${escaped}`);
  const match = before.exec(text) ?? after.exec(text);
  return match?.[1] === "左" ? "左" : match?.[1] === "右" ? "右" : undefined;
}

type HandSide = "left" | "right";
const holdingVerb = /拿|握|持|捏|压|按|扶|托|举|抓|攥|端|捧|夹|拨|触摸|碰|放|提|拎|抱|拉|推|翻|写|画|递|接|拍|敲/;
const handNegation = /不|没|没有|别|勿|避免|禁止|不得|放下|松开|空出|空着/;
const handToken = /(左手|右手|双手|两只手|两手)(?!边|侧|旁)/;

function handLabel(hand: HandSide) {
  return hand === "left" ? "左" : "右";
}

// ACT: 只收集 ShotIR 中明确登记的持手；“未知/空手”不参与判断。跨拍换手时，任一拍用过的手都算合法。
function handsForProp(ir: ShotIr, subjectId: string, propId: string) {
  const hands = new Set<HandSide>();
  for (const beat of ir.timeline.beats) {
    const entry = beat.hands?.find(item => item.subjectId === subjectId);
    if (!entry) continue;
    if (entry.left?.trim() === propId) hands.add("left");
    if (entry.right?.trim() === propId) hands.add("right");
  }
  const prop = (ir.props ?? []).find(item => item.id === propId);
  if (prop?.holderId === subjectId) {
    if (prop.hand === "left" || prop.hand === "both") hands.add("left");
    if (prop.hand === "right" || prop.hand === "both") hands.add("right");
  }
  return hands;
}

function propHolders(ir: ShotIr, propId: string) {
  const holders = new Set<string>();
  for (const beat of ir.timeline.beats) {
    for (const entry of beat.hands ?? []) {
      if (entry.left?.trim() === propId || entry.right?.trim() === propId) holders.add(entry.subjectId);
    }
  }
  const prop = (ir.props ?? []).find(item => item.id === propId);
  if (prop?.holderId) holders.add(prop.holderId);
  return holders;
}

/**
 * ACT: A9 正文是最终 Prompt 的源；ShotIR 必须与它同源。这里不只比对机位，还把“谁用哪只手拿/压哪个道具”
 * 这类可判定的客观事实对上：明确的持手或持有人冲突直接作为 error，不在生成后才发现两套内容。
 * 只处理同一分句里同时出现主体、道具、持手和一个操作动词的情况；不确定时不猜、不报。
 */
function handPropConflicts(ir: ShotIr, evidence: ShotCameraEvidence[]) {
  const issues: ShotIrIssue[] = [];
  const props = (ir.props ?? []).filter(prop => prop.name.trim());
  if (!props.length) return issues;
  const seen = new Set<string>();
  for (const item of evidence) {
    // ACT: 手部清单常用顿号并列（“左手空手、右手持笔”）；不拆开会把前一只手和后面的道具拼成一句，误判持手冲突。
    for (const clause of item.text.split(/[。；;，,、\n]/)) {
      if (!clause.trim() || handNegation.test(clause) || !holdingVerb.test(clause)) continue;
      const handMatch = handToken.exec(clause);
      if (!handMatch) continue;
      const token = handMatch[1];
      // ACT: 手部词前面若是未登记的人名（如“小王左手…”），不能退回到唯一主体身上硬判；
      // 只处理能确认归属的句子，宁可少检也不把别人手的动作算到 ShotIR 主体头上。
      const prefixName = clause.slice(0, handMatch.index).match(/([\u4e00-\u9fa5]{2,4}?)(?:的|用|把|以|将|就|又|再)?$/)?.[1];
      if (prefixName && !ir.subject.some(subject => subject.name === prefixName)) continue;
      const observed: HandSide[] = token === "左手" ? ["left"] : token === "右手" ? ["right"] : ["left", "right"];
      const candidates = props.filter(prop => clause.includes(prop.name));
      if (!candidates.length) continue;
      candidates.sort((left, right) => right.name.length - left.name.length);
      // ACT: 同句出现多个等长道具名时无法确定归属，宁可不报，也不猜。
      if (candidates.length > 1 && candidates[1].name.length === candidates[0].name.length) continue;
      const prop = candidates[0];
      const subjectMatches = ir.subject.filter(subject => clause.includes(subject.name));
      const subject = subjectMatches.length === 1 ? subjectMatches[0] : !subjectMatches.length && ir.subject.length === 1 ? ir.subject[0] : undefined;
      if (!subject) continue;
      const handText = observed.length === 2 ? "双手" : `${handLabel(observed[0])}手`;
      const expected = handsForProp(ir, subject.id, prop.id);
      const holders = propHolders(ir, prop.id);
      if (!expected.size) {
        if (!holders.size || holders.has(subject.id)) continue;
        const names = [...holders].map(id => ir.subject.find(subjectItem => subjectItem.id === id)?.name ?? id).join("、");
        const key = `${item.source}\u0000${subject.id}\u0000${prop.id}\u0000holder`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push({
          path: "props", code: "prop_holder_conflict", severity: "error",
          message: `${item.source}写「${subject.name}${handText}操作${prop.name}」，但 ShotIR 记录的持有人说${names}；A9 正文与 ShotIR 的持有人不一致，请先统一再生成。`,
        });
        continue;
      }
      const missing = observed.filter(hand => !expected.has(hand));
      if (!missing.length) continue;
      const key = `${item.source}\u0000${subject.id}\u0000${prop.id}\u0000${observed.join("+")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const expectedText = expected.size === 2 ? "左右手" : `${handLabel([...expected][0])}手`;
      issues.push({
        path: "timeline.beats.hands", code: "prop_hand_conflict", severity: "error",
        message: `${item.source}写「${subject.name}${handText}操作${prop.name}」，但 ShotIR 中${subject.name}只有${expectedText}涉及该道具；A9 正文与 ShotIR 的持手不一致，请先统一再生成。`,
      });
    }
  }
  return issues;
}

/**
 * 检查 ShotIR 与实际会提交给供应商的镜头文字是否冲突。
 * 只比较双方都明确写出的项；不确定不猜，不阻断没有证据的镜头。
 * ACT: 镜头文字是自由文本，因此分级处理：
 * - 方位/俯仰/高度按一整组观察值判定：有一个值与计划兼容，就视为运镜过程或复合描述；
 *   全部不兼容时，只有一个明确值才作为 error，多个不同值只作 warning，避免硬阻断合法运镜；
 * - 人物/道具的屏幕左右站位依赖上下文，作为 warning 返回，由 shotPlanCheck 在生成前提示；
 * 否定句、物品描述里的跨界子串仍不参与判断。
 */
export function checkShotCameraConsistency(ir: ShotIr, evidence: ShotCameraEvidence[]): ShotIrIssue[] {
  const issues: ShotIrIssue[] = [];
  const plannedAzimuth = planAzimuth(ir.cameraAngle.azimuth);
  const plannedPitch = planPitch(ir.cameraAngle.pitch);
  const plannedHeight = planHeight(ir.cameraAngle.height);
  const plannedLabel = [azimuthLabels[ir.cameraAngle.azimuth], pitchLabels[ir.cameraAngle.pitch], heightLabels[ir.cameraAngle.height]].filter(Boolean).join("，");
  for (const item of evidence) {
    if (!item.text.trim()) continue;
    const observed = cameraFromText(item.text);
    const azimuths = [...observed.azimuths];
    const azimuthLevel = conflictLevel(azimuths, value => azimuthConflict(plannedAzimuth, value));
    if (azimuthLevel !== "none") {
      const labels = azimuths.map(value => azimuthValueLabels[value]).join("、");
      issues.push({
        path: "cameraAngle.azimuth", code: "camera_azimuth_conflict", severity: azimuthLevel,
        message: azimuthLevel === "error"
          ? `${item.source}的镜头方位与 ShotIR 冲突：ShotIR 为${plannedLabel}，${item.source}写的是${labels}；请先统一机位方位。`
          : `${item.source}的镜头方位与 ShotIR 不一致：ShotIR 为${plannedLabel}，${item.source}同时写到${labels}；可能是运镜过程或复合描述，请核对。`,
      });
    }
    const pitches = [...observed.pitches];
    const pitchLevel = conflictLevel(pitches, value => value !== plannedPitch);
    if (pitchLevel !== "none") {
      const labels = pitches.map(value => pitchValueLabels[value]).join("、");
      issues.push({
        path: "cameraAngle.pitch", code: "camera_pitch_conflict", severity: pitchLevel,
        message: pitchLevel === "error"
          ? `${item.source}的俯仰与 ShotIR 冲突：ShotIR 为${pitchLabels[ir.cameraAngle.pitch]}，${item.source}写的是${labels}；请先统一俯仰。`
          : `${item.source}的俯仰与 ShotIR 不一致：ShotIR 为${pitchLabels[ir.cameraAngle.pitch]}，${item.source}同时写到${labels}；可能是运镜过程或复合描述，请核对。`,
      });
    }
    const heights = [...observed.heights];
    const heightLevel = conflictLevel(heights, value => value !== plannedHeight);
    if (heightLevel !== "none") {
      const labels = heights.map(value => heightLabels[value]).join("、");
      issues.push({
        path: "cameraAngle.height", code: "camera_height_conflict", severity: heightLevel,
        message: heightLevel === "error"
          ? `${item.source}的机位高度与 ShotIR 冲突：ShotIR 为${heightLabels[ir.cameraAngle.height]}，${item.source}写的是${labels}；请先统一机位高度。`
          : `${item.source}的机位高度与 ShotIR 不一致：ShotIR 为${heightLabels[ir.cameraAngle.height]}，${item.source}同时写到${labels}；可能是运镜过程或复合描述，请核对。`,
      });
    }
  }
  const plannedAnchors = ir.consistencyAnchors.map(anchor => anchor.description).join("\n");
  for (const subject of ir.subject) {
    const planned = positionFor(plannedAnchors, subject.name);
    const seen = evidence.flatMap(item => {
      const position = positionFor(item.text, subject.name);
      return position ? [{ source: item.source, position }] : [];
    });
    if (planned) {
      for (const item of seen) if (item.position !== planned) issues.push({
        path: "consistencyAnchors", code: "subject_position_conflict", severity: "warning",
        message: `${item.source}里「${subject.name}」的左右站位与 ShotIR 冲突：ShotIR 为${planned}，${item.source}为${item.position}；请先统一人物站位。`,
      });
    } else if (new Set(seen.map(item => item.position)).size > 1) {
      issues.push({
        path: "consistencyAnchors", code: "subject_position_conflict", severity: "warning",
        message: `不同来源里「${subject.name}」的左右站位不一致：${seen.map(item => `${item.source}=${item.position}`).join("，")}；请先统一人物站位。`,
      });
    }
  }
  for (const prop of ir.props ?? []) {
    const planned = positionFor(plannedAnchors, prop.name);
    const seen = evidence.flatMap(item => {
      const position = positionFor(item.text, prop.name);
      return position ? [{ source: item.source, position }] : [];
    });
    if (planned) {
      for (const item of seen) if (item.position !== planned) issues.push({
        path: "props", code: "prop_position_conflict", severity: "warning",
        message: `${item.source}里「${prop.name}」的左右位置与 ShotIR 冲突：ShotIR 为${planned}，${item.source}为${item.position}；请先统一道具位置。`,
      });
    } else if (new Set(seen.map(item => item.position)).size > 1) {
      issues.push({
        path: "props", code: "prop_position_conflict", severity: "warning",
        message: `不同来源里「${prop.name}」的左右位置不一致：${seen.map(item => `${item.source}=${item.position}`).join("，")}；请先统一道具位置。`,
      });
    }
  }
  issues.push(...handPropConflicts(ir, evidence));
  return issues;
}
