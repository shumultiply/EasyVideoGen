import { z } from "zod";
import {
  cameraAzimuthValues,
  cameraHeightValues,
  cameraMoveValues,
  cameraPitchValues,
  focalLengthValues,
  shotTypeValues,
} from "./enums.ts";

/**
 * ShotIR：与具体生成模型无关的镜头中间表示。
 *
 * 12 个必填维度取各生成模式的交集。字段都保持"可写成一句人话"的粒度，
 * 方言适配器再决定怎么把它们拼成供应商提示词。这里只冻结结构与校验，
 * 不承担任何供应商差异。
 */
export const SHOT_IR_VERSION = 1;

const nonEmpty = z.string().trim().min(1);

// ACT: 数值枚举必须进入 JSON Schema（literal union 生成 anyOf/const），模型在调用前就能看到合法集合，
// 不能只靠运行期的 refine 拒绝。
function numberEnum<T extends readonly number[]>(values: T) {
  const literals = values.map(value => z.literal(value)) as unknown as [z.ZodLiteral<T[number]>, ...z.ZodLiteral<T[number]>[]];
  return z.union(literals);
}

export function subjectIdentityIssues(subjects: readonly { id: string; name?: string; attributes: readonly { key: string; value: string }[] }[]): ShotIrIssue[] {
  const issues: ShotIrIssue[] = [];
  for (const [index, subject] of subjects.entries()) {
    const identities = [...new Set(subject.attributes
      .filter(attribute => attribute.key === "characterId")
      .map(attribute => attribute.value.trim())
      .filter(Boolean))];
    if (identities.length > 1) {
      issues.push({
        path: `subject.${index}.attributes`,
        code: "subject_identity_conflict",
        severity: "error",
        message: `主体「${subject.name ?? subject.id}」声明了多个互相冲突的 characterId（${identities.join("、")}）；一个人物主体只能绑定一个角色`,
      });
    }
  }
  return issues;
}

export const shotIrSchema = z.strictObject({
  version: z.literal(SHOT_IR_VERSION),
  /** 镜头血缘键；同一镜头重生成时保持稳定。 */
  shotId: z.string().trim().min(1).optional(),
  // ACT: 纯环境/空镜没有人物主体也合法；不能为了通过 schema 强迫模型虚构主体。
  subject: z.array(z.strictObject({
    id: nonEmpty.describe("稳定主体 ID；可以直接写角色 characterId，或用业务主体 ID 并在 attributes 中登记角色身份"),
    name: nonEmpty,
    attributes: z.array(z.strictObject({ key: nonEmpty, value: nonEmpty }))
      .describe("主体属性 [{ key, value }]；人物身份写 { key: \"characterId\", value: \"<角色ID>\" }，不能把 characterId 写在主体顶层"),
  })).default([]).describe("画面主体列表；人物身份用 subject.id 或 attributes 里的 characterId 关联角色，两种写法均可"),
  // ACT: 物理合同层。props 记录道具账本，environment 记录场所与人群，timeline.beats 记录每拍的手部占用与接触，
  // 让"道具在谁手里、哪只手参与接触"成为可校验的数据，而不是散文里的隐含前提。
  props: z.array(z.strictObject({
    id: nonEmpty,
    name: nonEmpty,
    holderId: z.string().trim().min(1).optional(),
    hand: z.enum(["left", "right", "both"]).optional(),
  })).optional(),
  environment: z.strictObject({
    /** 场所类型只描述空间，不代表必须有人群；人群仅来自剧本、用户设定或明确设计提案。 */
    place: nonEmpty,
    description: nonEmpty,
    crowd: z.array(z.strictObject({
      who: nonEmpty,
      doing: nonEmpty,
      interaction: z.string().trim().min(1).optional(),
    })).optional(),
    /** 人群是否真的进入画面（构图能拍到），用于提示"人群写了但被裁掉"。 */
    crowdVisible: z.boolean().optional(),
  }).optional(),
  action: z.array(z.strictObject({
    beat: z.number().int().nonnegative(),
    description: nonEmpty,
    /** 与 timeline.beats 同义的兼容时间字段；保留调用方已给出的时间，不参与渲染之外的静默删除。 */
    startSeconds: z.number().nonnegative().optional(),
    endSeconds: z.number().positive().optional(),
  })).min(1),
  shotSize: z.enum(shotTypeValues),
  cameraAngle: z.strictObject({
    /** 方位角：0° 正面，顺时针每 45° 一档。 */
    azimuth: numberEnum(cameraAzimuthValues).describe(`机位方位角（度），合法值：${cameraAzimuthValues.join("、")}`),
    pitch: numberEnum(cameraPitchValues).describe(`俯仰角（度），合法值：${cameraPitchValues.join("、")}`),
    height: z.enum(cameraHeightValues),
  }),
  cameraMove: z.strictObject({
    move: z.enum(cameraMoveValues),
    direction: z.string().trim().min(1).optional(),
    speed: z.enum(["slow", "medium", "fast"]).optional(),
    description: z.string().trim().min(1).optional(),
  }),
  optics: z.strictObject({
    focalLengthMm: numberEnum(focalLengthValues).describe(`焦段（mm），合法值：${focalLengthValues.join("、")}`),
    depthOfField: z.enum(["shallow", "medium", "deep"]),
    focusPull: z.string().trim().min(1).optional(),
  }),
  lighting: z.strictObject({
    direction: z.enum(["front", "frontLeft", "left", "backLeft", "back", "backRight", "right", "frontRight", "top", "bottom"]),
    quality: z.enum(["hard", "soft", "mixed"]),
    colorTemperatureK: z.number().int().min(1000).max(20000),
  }),
  colorGrade: z.strictObject({
    look: nonEmpty,
    saturation: z.number().min(0).max(2).optional(),
    anchors: z.array(nonEmpty).optional(),
  }),
  microDetail: z.array(nonEmpty),
  timeline: z.strictObject({
    durationSeconds: z.number().positive(),
    beats: z.array(z.strictObject({
      startSeconds: z.number().nonnegative(),
      endSeconds: z.number().positive(),
      description: nonEmpty,
      /** 本拍每人的手部占用：值写 "free"（空手）或 props 里的道具 id。缺省视为未知。 */
      hands: z.array(z.strictObject({
        subjectId: nonEmpty,
        left: z.string().trim().min(1).optional(),
        right: z.string().trim().min(1).optional(),
      })).optional(),
      /** 本拍发生的接触；双方使用的手必须空闲。 */
      contacts: z.array(z.strictObject({
        from: z.strictObject({ subjectId: nonEmpty, hand: z.enum(["left", "right"]) }),
        to: z.strictObject({ subjectId: nonEmpty, hand: z.enum(["left", "right"]) }),
        point: z.string().trim().min(1).optional(),
      })).optional(),
    })),
    timestamps: z.array(z.number().nonnegative()).optional(),
  }),
  audio: z.strictObject({
    dialogue: z.array(z.strictObject({
      speaker: nonEmpty,
      text: nonEmpty,
      startSeconds: z.number().nonnegative().optional(),
    })),
    ambience: z.string().trim().min(1).optional(),
    ambient: z.array(nonEmpty).optional(),
    foley: z.array(nonEmpty).optional(),
    music: z.string().trim().min(1).optional(),
  }),
  consistencyAnchors: z.array(z.strictObject({
    kind: z.enum(["character", "style", "prop", "palette"]),
    description: nonEmpty,
  })),
});

export type ShotIr = z.infer<typeof shotIrSchema>;

export type ShotIrIssue = {
  path: string;
  code: string;
  message: string;
  severity: "error" | "warning";
};

export type ShotIrValidationOptions = {
  /** 本次请求实际挂了几个参考媒体。 */
  referenceCount?: number;
  /** 目标模型的参考媒体上限；未声明表示不校验。 */
  maxReferences?: number;
  /** 目标模型的单镜时长上限（秒）；未声明表示不校验。 */
  maxDurationSeconds?: number;
  /** 对白语速预算，默认 4 字/秒。 */
  charsPerSecond?: number;
  /** 单拍最短时长（秒），默认 0.6s。 */
  minBeatSeconds?: number;
  /** 本次实际提交给供应商的时长；提供时要求与 timeline.durationSeconds 一致。 */
  expectedDurationSeconds?: number;
  /** 只有显式 shotPlanCheck 才返回节拍密度等创作经验提示。 */
  experienceHints?: boolean;
};

export type ShotIrValidation = {
  ok: boolean;
  issues: ShotIrIssue[];
  value?: ShotIr;
};

/**
 * 纯函数校验：同一份输入两次调用结果一致，不读时间、不读环境。
 * 结构问题交给 zod；跨字段约束（对白预算/参考数/时长）在这里补。
 */
export function validateShotIr(value: unknown, options: ShotIrValidationOptions = {}): ShotIrValidation {
  const parsed = shotIrSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map(issue => ({
        path: issue.path.join("."),
        code: String(issue.code),
        message: issue.message,
        severity: "error",
      })),
    };
  }
  const ir = parsed.data;
  const issues: ShotIrIssue[] = [];

  const charsPerSecond = options.charsPerSecond ?? 4;
  const dialogueLength = ir.audio.dialogue.reduce((total, line) => total + line.text.length, 0);
  const budget = Math.floor(ir.timeline.durationSeconds * charsPerSecond);
  if (dialogueLength > budget) {
    issues.push({
      path: "audio.dialogue",
      code: "dialogue_over_budget",
      message: `对白共 ${dialogueLength} 字，超过 ${ir.timeline.durationSeconds}s × ${charsPerSecond} 字/秒 = ${budget} 字的语速预算`,
      severity: "warning",
    });
  }

  if (options.maxDurationSeconds !== undefined && ir.timeline.durationSeconds > options.maxDurationSeconds) {
    issues.push({
      path: "timeline.durationSeconds",
      code: "duration_over_limit",
      message: `镜头时长 ${ir.timeline.durationSeconds}s 超过模型上限 ${options.maxDurationSeconds}s`,
      severity: "error",
    });
  }

  if (options.expectedDurationSeconds !== undefined && Math.abs(ir.timeline.durationSeconds - options.expectedDurationSeconds) > 1e-6) {
    issues.push({
      path: "timeline.durationSeconds",
      code: "duration_mismatch",
      message: `计划时长 ${ir.timeline.durationSeconds}s 与实际请求时长 ${options.expectedDurationSeconds}s 不一致；请先统一再生成`,
      severity: "error",
    });
  }

  if (options.maxReferences !== undefined && (options.referenceCount ?? 0) > options.maxReferences) {
    issues.push({
      path: "consistencyAnchors",
      code: "reference_count_exceeded",
      message: `参考媒体 ${options.referenceCount ?? 0} 个，超过模型上限 ${options.maxReferences} 个`,
      severity: "error",
    });
  }

  for (const [index, beat] of ir.timeline.beats.entries()) {
    if (beat.endSeconds <= beat.startSeconds) {
      issues.push({
        path: `timeline.beats.${index}`,
        code: "beat_range_invalid",
        message: `第 ${index + 1} 个节拍结束时间必须晚于开始时间`,
        severity: "error",
      });
    }
    if (beat.startSeconds >= ir.timeline.durationSeconds || beat.endSeconds > ir.timeline.durationSeconds) {
      issues.push({
        path: `timeline.beats.${index}`,
        code: "beat_out_of_range",
        message: `第 ${index + 1} 个节拍时间超出镜头时长 ${ir.timeline.durationSeconds}s`,
        severity: "error",
      });
    }
  }
  for (const [index, action] of ir.action.entries()) {
    if ((action.startSeconds !== undefined && action.startSeconds > ir.timeline.durationSeconds)
      || (action.endSeconds !== undefined && action.endSeconds > ir.timeline.durationSeconds)
      || (action.startSeconds !== undefined && action.endSeconds !== undefined && action.endSeconds <= action.startSeconds)) {
      issues.push({
        path: `action.${index}`,
        code: "action_time_out_of_range",
        message: `第 ${index + 1} 个动作的时间范围无效或超出镜头时长 ${ir.timeline.durationSeconds}s`,
        severity: "error",
      });
    }
  }

  // ACT: 物理合同层。以下规则与前文的结构校验分离：结构合法但物理不成立的镜头，必须在生成前被拦住。
  const minBeatSeconds = options.minBeatSeconds ?? 0.6;
  const freeHands = new Set(["free", "empty", "空", "空手", "未持物"]);
  const subjectIds = new Set(ir.subject.map(subject => subject.id));
  if (subjectIds.size !== ir.subject.length) {
    issues.push({
      path: "subject",
      code: "subject_id_duplicate",
      message: "subject 中存在重复 id；手部与接触引用会指向不确定的主体",
      severity: "error",
    });
  }
  issues.push(...subjectIdentityIssues(ir.subject));
  const propIds = new Set((ir.props ?? []).map(prop => prop.id));
  if (propIds.size !== (ir.props ?? []).length) {
    issues.push({
      path: "props",
      code: "prop_id_duplicate",
      message: "props 中存在重复 id；手部占用会指向不确定的道具",
      severity: "error",
    });
  }
  const handState = (beat: ShotIr["timeline"]["beats"][number], subjectId: string, hand: "left" | "right") =>
    beat.hands?.find(entry => entry.subjectId === subjectId)?.[hand]?.trim();

  for (const [index, beat] of ir.timeline.beats.entries()) {
    const seconds = beat.endSeconds - beat.startSeconds;
    if (options.experienceHints && seconds < minBeatSeconds - 1e-6) {
      issues.push({
        path: `timeline.beats.${index}`,
        code: "beat_too_short",
        message: `经验提示：第 ${index + 1} 个节拍只有 ${seconds.toFixed(2)}s，低于推荐的 ${minBeatSeconds}s；可拆成更多段或合并动作`,
        severity: "warning",
      });
    }
    for (const [contactIndex, contact] of (beat.contacts ?? []).entries()) {
      for (const side of [contact.from, contact.to]) {
        if (!subjectIds.has(side.subjectId)) {
          issues.push({
            path: `timeline.beats.${index}.contacts.${contactIndex}`,
            code: "contact_subject_unknown",
            message: `第 ${index + 1} 拍：接触引用了未登记的 subjectId：${side.subjectId}`,
            severity: "error",
          });
          continue;
        }
        const value = handState(beat, side.subjectId, side.hand);
        // ACT: 有接触但手部状态未知时必须要求补全，不能当作空手放行。
        if (!value) {
          issues.push({
            path: `timeline.beats.${index}.contacts.${contactIndex}`,
            code: "contact_hand_unknown",
            message: `第 ${index + 1} 拍：${side.subjectId} 参与接触的${side.hand === "left" ? "左" : "右"}手未登记 hand 状态；请写 "free" 或道具 id`,
            severity: "error",
          });
          continue;
        }
        if (freeHands.has(value.toLowerCase())) continue;
        const propName = (ir.props ?? []).find(prop => prop.id === value)?.name ?? value;
        issues.push({
          path: `timeline.beats.${index}.contacts.${contactIndex}`,
          code: "contact_hand_busy",
          message: `第 ${index + 1} 拍：${side.subjectId} 的${side.hand === "left" ? "左" : "右"}手正在持「${propName}」，不能同时参与接触；请先换手、放下或改动作`,
          severity: "error",
        });
      }
      // ACT: 同一主体用左右手互握/拍手是合法接触；只有同一只手自己接触自己才矛盾。
      if (contact.from.subjectId === contact.to.subjectId && contact.from.hand === contact.to.hand) {
        issues.push({
          path: `timeline.beats.${index}.contacts.${contactIndex}`,
          code: "contact_self_hand",
          message: `第 ${index + 1} 拍：${contact.from.subjectId} 的同一只手不能自我接触；拍手或双手互握请分别登记左右手`,
          severity: "error",
        });
      }
    }
    for (const entry of beat.hands ?? []) {
      if (!subjectIds.has(entry.subjectId)) {
        issues.push({
          path: `timeline.beats.${index}.hands`,
          code: "hand_subject_unknown",
          message: `第 ${index + 1} 拍的手部占用引用了未登记的 subjectId：${entry.subjectId}`,
          severity: "error",
        });
      }
      for (const value of [entry.left, entry.right]) {
        if (!value || freeHands.has(value.toLowerCase()) || propIds.has(value)) continue;
        issues.push({
          path: `timeline.beats.${index}.hands`,
          code: "hand_prop_unknown",
          message: `第 ${index + 1} 拍引用了未登记的道具 id：${value}；请写 "free" 或 props 里的 id`,
          severity: "error",
        });
      }
    }
  }

  // ACT: 节拍预算只按每 1.5s 至多一个节拍计数；它不代表已校验一拍内的动作链密度。
  const maxBeats = Math.max(2, Math.floor(ir.timeline.durationSeconds / 1.5));
  if (options.experienceHints && ir.timeline.beats.length > maxBeats) {
    issues.push({
      path: "timeline.beats",
      code: "beat_over_budget",
      message: `经验提示：${ir.timeline.durationSeconds}s 内排了 ${ir.timeline.beats.length} 个节拍，超出推荐的 ${maxBeats} 个节拍预算；可拆成 ${Math.ceil(ir.timeline.beats.length / maxBeats)} 段`,
      severity: "warning",
    });
  }

  if (ir.environment?.crowd?.length && ir.environment.crowdVisible === false) {
    issues.push({
      path: "environment.crowdVisible",
      code: "crowd_out_of_frame",
      message: "人群已写但声明不在画面内；中景以内请让前景有人经过或后景成组可辨，否则会被生成成空场",
      severity: "warning",
    });
  }

  for (const [index, prop] of (ir.props ?? []).entries()) {
    if (prop.holderId && !subjectIds.has(prop.holderId)) {
      issues.push({
        path: `props.${index}.holderId`,
        code: "prop_holder_unknown",
        message: `道具「${prop.name}」的持有人 ${prop.holderId} 不在 subject 列表`,
        severity: "error",
      });
    }
  }

  const hasContacts = ir.timeline.beats.some(beat => beat.contacts?.length);
  if (hasContacts && !ir.microDetail.length) {
    issues.push({
      path: "microDetail",
      code: "material_cue_missing",
      message: "存在身体接触但没有写材质光响应；每个接触动作至少写一处可见的受力或反光细节",
      severity: "warning",
    });
  }

  return { ok: !issues.some(issue => issue.severity === "error"), issues, value: ir };
}

/** 与 validateShotIr 同一实现的显式别名：生成前做物理合同检查时用它。 */
export const validateShotPlan = validateShotIr;

type TimedAction = { beat: number; startSeconds?: number; endSeconds?: number };
type TimedBeat = { startSeconds: number; endSeconds: number };

/**
 * ACT: action 与节拍的时间归属。只有单一时间边界时也必须先用它排除“确定不属于本拍”的动作，
 * 时间信息不足才退回 beat 槽位；返回 undefined 表示只能按槽位判断。
 */
export function actionBeatTiming(action: TimedAction, beat: TimedBeat): boolean | undefined {
  const { startSeconds, endSeconds } = action;
  if (startSeconds === undefined && endSeconds === undefined) return undefined;
  if (startSeconds !== undefined && startSeconds >= beat.endSeconds) return false;
  if (endSeconds !== undefined && endSeconds <= beat.startSeconds) return false;
  if (startSeconds !== undefined && endSeconds !== undefined) {
    return startSeconds < beat.endSeconds && endSeconds > beat.startSeconds;
  }
  if (startSeconds !== undefined && startSeconds >= beat.startSeconds) return true;
  if (endSeconds !== undefined && endSeconds <= beat.endSeconds) return true;
  return undefined;
}

/**
 * 某一时刻是否已经处于该动作区间。t=0 的关键帧只能接纳此刻已经成立的状态；
 * 只有结束时间而没有开始时间，不能证明动作在 t=0 已开始，返回 false。
 */
export function actionActiveAt(action: TimedAction, seconds: number): boolean {
  if (action.startSeconds === undefined) return false;
  if (action.startSeconds > seconds + 1e-6) return false;
  if (action.endSeconds !== undefined && action.endSeconds <= seconds + 1e-6) return false;
  return true;
}

/** action 是否属于某一拍；时间不足时按 beat 槽位（beat 为 1 基，0 也表示第一拍）。 */
export function actionBelongsToBeat(action: TimedAction, beat: TimedBeat, beatIndex: number): boolean {
  const timing = actionBeatTiming(action, beat);
  if (timing !== undefined) return timing;
  const slot = action.beat <= 0 ? 0 : action.beat - 1;
  return slot === beatIndex;
}

export type MediaModeCounts = { image: number; video: number; audio: number };

function referenceLimit(mode: readonly string[], type: "image" | "video" | "audio") {
  const token = mode.find(item => typeof item === "string" && item.startsWith(`${type}Reference:`));
  return Number(token?.split(":")[1] ?? 0);
}

/**
 * mode×素材唯一规则：手工节点与 Agent 提交共用。
 * text 零素材；singleImage 恰好一张图；startEndRequired 首尾两张图；帧模式单图为尾帧；
 * 参考模式按模型声明的 image/video/audioReference:N 上限判断。
 */
export function mediaModeMatches(mode: unknown, counts: MediaModeCounts): boolean {
  if (mode === undefined || mode === null || mode === "") return true;
  const total = counts.image + counts.video + counts.audio;
  if (Array.isArray(mode)) {
    return total > 0 && mode.every(item => typeof item === "string")
      && counts.image <= referenceLimit(mode as string[], "image")
      && counts.video <= referenceLimit(mode as string[], "video")
      && counts.audio <= referenceLimit(mode as string[], "audio");
  }
  if (typeof mode !== "string") return true;
  if (mode === "text") return total === 0;
  if (mode === "singleImage") return counts.image === 1 && counts.video === 0 && counts.audio === 0;
  if (mode === "startEndRequired") return counts.image === 2 && counts.video === 0 && counts.audio === 0;
  if (mode === "endFrameOptional" || mode === "startFrameOptional") {
    return counts.image >= 1 && counts.image <= 2 && counts.video === 0 && counts.audio === 0;
  }
  return true;
}
