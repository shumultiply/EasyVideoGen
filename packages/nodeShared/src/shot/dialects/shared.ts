import type { ShotIr } from "../shotIr.ts";

const azimuthLabels: Record<number, string> = {
  0: "正面",
  45: "右前四分之三",
  90: "右侧面",
  135: "右后四分之三",
  180: "背面",
  225: "左后四分之三",
  270: "左侧面",
  315: "左前四分之三",
};

const cameraHeightLabels = {
  ground: "地面机位",
  low: "低机位",
  eyeLevel: "视线高度机位",
  high: "高机位",
  overhead: "顶视机位",
} as const;

const cameraPitchLabels: Record<number, string> = {
  [-30]: "仰视",
  0: "平视",
  30: "俯视",
};

const lightingDirectionLabels = {
  front: "正面",
  frontLeft: "左前方",
  left: "左侧",
  backLeft: "左后方",
  back: "背面",
  backRight: "右后方",
  right: "右侧",
  frontRight: "右前方",
  top: "顶部",
  bottom: "底部",
} as const;

const lightingQualityLabels = {
  hard: "硬光",
  soft: "柔光",
  mixed: "混合光",
} as const;

export function formatSubjects(subjects: ShotIr["subject"], referenceMarkers: "numbered" | "role" | "none", options?: { identityOnly?: boolean; imageSlotNumbers?: number[] }): string[] {
  return subjects.map((subject, index) => {
    // ACT: 图生视频的首帧已经定死外观，再写一遍属性只会和画面打架；此时只保留身份标记。
    const attributes = options?.identityOnly ? "" : subject.attributes.map(({ key, value }) => `${key}=${value}`).join("，");
    const description = `${subject.name}${attributes ? `（${attributes}）` : ""}`;
    if (referenceMarkers === "role") {
      // ACT: <Subject N> 是供应商的图片槽位，不是 ShotIR subject 下标；没有真实参考图时不输出空标记。
      const slot = options?.imageSlotNumbers?.[index];
      return slot ? `<Subject ${slot}>：${description}` : description;
    }
    if (referenceMarkers === "numbered") return `角色${index + 1}：${description}`;
    return description;
  });
}

export function formatEnvironment(ir: ShotIr, options?: { continuation?: boolean }): string[] {
  const environment = ir.environment;
  if (!environment) return [];
  const crowd = environment.crowd ?? [];
  const place = environment.place.trim();
  const description = environment.description.trim();
  // ACT: 首帧只锁定静态外观，但 environment.description 里可能混有窗帘飘动、蒸汽翻卷、光影变化等动态；
  // 当前结构无法可靠切分静态与动态，因此不做整段删除，只标注为“延续”，避免动态随 I2V 删减一起消失。
  const prefix = options?.continuation ? "环境延续" : "场景";
  const lines = [`${prefix}：${place}${description && description !== place ? `，${description}` : ""}`];
  if (crowd.length) {
    lines.push(`现场人群：${crowd.map(item => `${item.who}${item.doing}${item.interaction ? `，${item.interaction}` : ""}`).join("；")}`);
  }
  return lines;
}

export function formatActions(ir: ShotIr): string[] {
  return [...ir.action].sort((left, right) => left.beat - right.beat).map(action => action.description);
}

export function formatCameraAngle(ir: ShotIr): string {
  return [
    ir.shotSize,
    azimuthLabels[ir.cameraAngle.azimuth],
    cameraPitchLabels[ir.cameraAngle.pitch],
    cameraHeightLabels[ir.cameraAngle.height],
  ].join("，");
}

// ACT: A9/A11 明确不写开尔文数值；这里把色温换算成可执行的冷暖倾向，避免编译器与技能规则互相冲突。
export function formatLighting(ir: ShotIr): string {
  const tone = ir.lighting.colorTemperatureK < 3500 ? "偏暖" : ir.lighting.colorTemperatureK > 5500 ? "偏冷" : "中性";
  return `光线：${lightingDirectionLabels[ir.lighting.direction]}${lightingQualityLabels[ir.lighting.quality]}，整体${tone}`;
}

export function formatOptics(ir: ShotIr, options: { focalLength: boolean }): string {
  const depth = { shallow: "浅景深", medium: "中等景深", deep: "深景深" }[ir.optics.depthOfField];
  const focus = ir.optics.focusPull ? `，焦点转移：${ir.optics.focusPull}` : "";
  const focal = options.focalLength ? `，${ir.optics.focalLengthMm}mm` : "";
  return `光学：${depth}${focal}${focus}`;
}

export function formatColorGrade(ir: ShotIr): string {
  const saturation = ir.colorGrade.saturation === undefined ? "" : `，饱和度${ir.colorGrade.saturation}`;
  const anchors = ir.colorGrade.anchors?.length ? `，色板${ir.colorGrade.anchors.join("、")}` : "";
  return `调色：${ir.colorGrade.look}${saturation}${anchors}`;
}

export function formatDetails(ir: ShotIr): string {
  return ir.microDetail.length ? `细节：${ir.microDetail.join("，")}` : "";
}

export function formatAudio(ir: ShotIr, options?: { includeDialogue?: boolean }): string[] {
  // ACT: 环境声与拟音是供应商可执行的创作信息；ambient/foley 不能被当成未知字段丢掉。
  const ambient = [...(ir.audio.ambience ? [ir.audio.ambience] : []), ...(ir.audio.ambient ?? [])];
  return [
    ...(options?.includeDialogue === false ? [] : ir.audio.dialogue.map(({ speaker, text }) => `【声音】${speaker}：${text}`)),
    ...(ambient.length ? [`环境声：${ambient.join("、")}`] : []),
    ...(ir.audio.foley?.length ? [`拟音：${ir.audio.foley.join("、")}`] : []),
    ...(ir.audio.music ? [`音乐：${ir.audio.music}`] : []),
  ];
}

export function formatAnchors(ir: ShotIr): string {
  return ir.consistencyAnchors.length
    ? `一致性锚点：${ir.consistencyAnchors.map(anchor => anchor.description).join("；")}`
    : "";
}

export function formatBeatDescriptions(ir: ShotIr): string[] {
  return formatTimelineSentences(ir).map(beat => beat.description);
}

export function formatTimelineSentences(ir: ShotIr): { startSeconds: number; endSeconds: number; description: string }[] {
  return ir.timeline.beats
    .map((beat, index) => ({ ...beat, index }))
    .sort((left, right) => left.startSeconds - right.startSeconds || left.index - right.index)
    .map(({ startSeconds, endSeconds, description }) => ({ startSeconds, endSeconds, description }));
}

// ACT: 只按规范化后的整句相等去重，不用 includes 或模糊包含；否则“拿起杯子”会误删“拿起杯子递给同伴”。
function normalizedActionDescription(value: string) {
  return value.trim().replace(/\s+/g, " ").replace(/[。；;，,、]+$/u, "");
}

export type ActionSequenceItem =
  | { kind: "timeline"; description: string; startSeconds: number; endSeconds: number; sequence: number }
  | { kind: "action"; description: string; beat: number; startSeconds?: number; endSeconds?: number };

/**
 * 按有效节拍合并 timeline.beats 与 action。
 * ACT: 去重只在同一节拍内进行：有 startSeconds 的 action 取所在 timeline 块，没有的取 action.beat；
 * 不同节拍出现同一描述必须保留。定位同样分两套：有秒数按时间块，没有秒数按 beat；
 * 只有 endSeconds 时也先按结束时间定位，不能直接退回 beat 槽位。
 * 带明确时间且落在某一拍内的 action 排在该拍之后，不能排到整拍之前。
 */
export function formatActionSequence(ir: ShotIr): ActionSequenceItem[] {
  const timeline: Extract<ActionSequenceItem, { kind: "timeline" }>[] = formatTimelineSentences(ir)
    .map((beat, index) => ({
      kind: "timeline" as const,
      description: beat.description,
      startSeconds: beat.startSeconds,
      endSeconds: beat.endSeconds,
      sequence: index + 1,
    }));
  const covered = new Map<string, Set<string>>();
  timeline.forEach((item, index) => covered.set(`timeline:${index}`, new Set([normalizedActionDescription(item.description)])));

  function actionTime(action: ShotIr["action"][number]) {
    if (action.startSeconds !== undefined) return action.startSeconds;
    return action.endSeconds;
  }

  // ACT: 返回 timeline 数组下标；0 表示放在第一个时间块之前，timeline.length 表示放在末尾。
  function slotFor(action: ShotIr["action"][number]) {
    if (!timeline.length) return 0;
    if (action.startSeconds !== undefined) {
      const time = action.startSeconds;
      const containing = timeline.findIndex(beat => time >= beat.startSeconds && time < beat.endSeconds);
      if (containing >= 0) return containing;
      const next = timeline.findIndex(beat => beat.startSeconds >= time);
      return next >= 0 ? next : timeline.length;
    }
    if (action.endSeconds !== undefined) {
      const time = action.endSeconds;
      const containing = timeline.findIndex(beat => time > beat.startSeconds && time <= beat.endSeconds);
      if (containing >= 0) return containing;
      const next = timeline.findIndex(beat => beat.startSeconds >= time);
      return next >= 0 ? next : timeline.length;
    }
    if (action.beat <= 0) return 0;
    return Math.min(action.beat - 1, timeline.length);
  }

  // ACT: 去重键代表“同一节拍”；有秒数时用所在时间块，否则用 action.beat。
  function beatKey(action: ShotIr["action"][number], slot: number) {
    if (!timeline.length) return `beat:${action.beat}`;
    if (actionTime(action) !== undefined) return slot < timeline.length ? `timeline:${slot}` : `beat:${action.beat}`;
    return action.beat >= 1 && action.beat <= timeline.length ? `timeline:${action.beat - 1}` : `beat:${action.beat}`;
  }

  type PendingAction = {
    item: Extract<ActionSequenceItem, { kind: "action" }>;
    index: number;
    slot: number;
    anchor: number;
    timed: boolean;
  };
  const pending: PendingAction[] = [];
  ir.action.forEach((action, index) => {
    const slot = slotFor(action);
    const key = beatKey(action, slot);
    const description = action.description.trim();
    const normalized = normalizedActionDescription(description);
    if (!normalized) return;
    const seen = covered.get(key) ?? new Set<string>();
    covered.set(key, seen);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    // ACT: 有秒数用秒数，没有秒数用所在 timeline 块的起点；同锚点再按原数组下标。
    const time = actionTime(action);
    const anchor = timeline.length
      ? time ?? (slot < timeline.length ? timeline[slot].startSeconds : timeline[timeline.length - 1].endSeconds)
      : 0;
    pending.push({
      item: {
        kind: "action",
        description,
        beat: action.beat,
        ...(action.startSeconds !== undefined ? { startSeconds: action.startSeconds } : {}),
        ...(action.endSeconds !== undefined ? { endSeconds: action.endSeconds } : {}),
      },
      index,
      slot,
      anchor,
      timed: time !== undefined,
    });
  });

  if (!timeline.length) {
    // ACT: 没有 timeline 时，有时间的组按秒数排、没时间的组按 beat 排；两组各自保持原数组顺序。
    const timed = pending.filter(entry => entry.timed)
      .sort((left, right) => left.anchor - right.anchor || left.index - right.index);
    const untimed = pending.filter(entry => !entry.timed)
      .sort((left, right) => left.item.beat - right.item.beat || left.index - right.index);
    return [...timed, ...untimed].map(entry => entry.item);
  }

  const groups: PendingAction[][] = Array.from({ length: timeline.length + 1 }, () => []);
  for (const entry of pending) groups[entry.slot].push(entry);
  const merged: ActionSequenceItem[] = [];
  for (const [index, item] of timeline.entries()) {
    const group = groups[index];
    const untimed = group.filter(entry => !entry.timed).sort((left, right) => left.anchor - right.anchor || left.index - right.index);
    const timed = group.filter(entry => entry.timed).sort((left, right) => left.anchor - right.anchor || left.index - right.index);
    merged.push(...untimed.map(entry => entry.item));
    merged.push(item);
    // ACT: 本拍内有明确时间的 action 必须排在整拍之后，不能抢到拍头。
    merged.push(...timed.map(entry => entry.item));
  }
  merged.push(...groups[timeline.length].map(entry => entry.item));
  return merged;
}

export function formatSeconds(seconds: number): string {
  return String(seconds);
}

/** A9 Timeline 使用的分:秒时间码；保留必要的小数，避免 0.5s 节拍被写成同一秒。 */
export function formatClock(seconds: number): string {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  const text = Number.isInteger(rest) ? String(Math.round(rest)).padStart(2, "0") : rest.toFixed(1).padStart(4, "0");
  return `${minutes}:${text}`;
}


/** 供应商可见的道具行：自然名称 + 谁用哪只手拿着。 */
export function formatPlanLines(ir: ShotIr, options?: { includeHolders?: boolean }): string[] {
  // ACT: holderId/hand 是供应商能执行的画面事实，必须编译进 Prompt。只留在内部账本里，
  // 模型没在自由文本重复一遍时，“谁用哪只手拿什么”就完全丢失了。
  // 有逐拍 hands 时逐拍行已承载持手，全局 holder 只作缺省回退，不能覆盖逐拍事实。
  const props = ir.props ?? [];
  if (!props.length) return [];
  const lines = [`关键道具：${props.map(prop => prop.name).join("、")}`];
  if (options?.includeHolders === false) return lines;
  for (const prop of props) {
    if (!prop.holderId) continue;
    const holder = ir.subject.find(item => item.id === prop.holderId)?.name ?? prop.holderId;
    if (!prop.hand) {
      lines.push(`${holder}持有${prop.name}（持手未指定）`);
    } else {
      const hand = prop.hand === "both" ? "双手" : prop.hand === "left" ? "左手" : "右手";
      lines.push(`${holder}的${hand}持${prop.name}`);
    }
  }
  return lines;
}

const freeHandValues = new Set(["free", "empty", "空", "空手", "未持物"]);

function freeHand(value: string | undefined) {
  return !value || freeHandValues.has(value.trim().toLowerCase());
}

function propName(ir: ShotIr, id: string | undefined) {
  if (!id) return "未登记";
  if (freeHand(id)) return "空手";
  return (ir.props ?? []).find(prop => prop.id === id)?.name ?? id;
}

function globalHolderProp(ir: ShotIr, subjectId: string, side: "left" | "right") {
  return (ir.props ?? []).find(prop => prop.holderId === subjectId && (prop.hand === side || prop.hand === "both"));
}

/** 单拍手部与接触行；逐拍事实优先，全局 holder 只在该手未登记时回退。 */
export function formatBeatPhysicalLines(ir: ShotIr, beat: ShotIr["timeline"]["beats"][number]): string[] {
  const lines: string[] = [];
  const hands = beat.hands ?? [];
  for (const subject of ir.subject) {
    const entry = hands.find(item => item.subjectId === subject.id);
    const sides: string[] = [];
    for (const side of ["left", "right"] as const) {
      const explicit = entry?.[side]?.trim();
      // ACT: 逐拍明确写空手时就是空手；只有未登记该手时才用全局 holder 兜底。
      const value = explicit ?? globalHolderProp(ir, subject.id, side)?.id;
      if (!value) continue;
      sides.push(`${side === "left" ? "左" : "右"}手${propName(ir, value)}`);
    }
    if (sides.length) lines.push(`${subject.name}${sides.join("、")}`);
    // ACT: 全局 holder 未写 hand 时，不能同时算到左右手；写成“持有，但持手未指定”。
    // 本拍双手都已明确时以逐拍事实为准，不再补全局未知持手。
    const covered = new Set([entry?.left?.trim(), entry?.right?.trim()].filter(Boolean));
    const unknownHolds = (ir.props ?? []).filter(prop => prop.holderId === subject.id && !prop.hand
      && !covered.has(prop.id)
      && !(entry && entry.left !== undefined && entry.right !== undefined));
    for (const prop of unknownHolds) lines.push(`${subject.name}持有${prop.name}（持手未指定）`);
    if (!entry && !sides.length && !unknownHolds.length) continue;
  }
  const contacts = beat.contacts ?? [];
  if (contacts.length) {
    const pairs = contacts.map(contact => {
      const from = ir.subject.find(subject => subject.id === contact.from.subjectId)?.name ?? contact.from.subjectId;
      const to = ir.subject.find(subject => subject.id === contact.to.subjectId)?.name ?? contact.to.subjectId;
      return `${from}${contact.from.hand === "left" ? "左" : "右"}手接触${to}${contact.to.hand === "left" ? "左" : "右"}手${contact.point ? `（${contact.point}）` : ""}`;
    });
    lines.push(`接触：${pairs.join("；")}`);
  }
  return lines;
}

/** 整镜逐拍物理行；没有任何逐拍 hands/contacts 时返回空，让调用方回退全局道具行。 */
export function formatPhysicalLines(ir: ShotIr): string[] {
  const beats = [...ir.timeline.beats].sort((left, right) => left.startSeconds - right.startSeconds);
  const hasBeatFacts = beats.some(beat => beat.hands?.length || beat.contacts?.length);
  if (!hasBeatFacts) return [];
  return beats.flatMap(beat => {
    const lines = formatBeatPhysicalLines(ir, beat);
    return lines.length ? [`${formatSeconds(beat.startSeconds)}-${formatSeconds(beat.endSeconds)}s：${lines.join("；")}`] : [];
  });
}
