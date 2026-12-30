import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { getAgentUserMessage } from "@/agent/runtime/sessions";
import type { VideoFramePolicy } from "@easyvideogen/node-shared/videoSettings";

export type EffectiveRequirement = {
  /** 按会话用户原话整理的有效要求；只含用户文字，不含模型推测与工具结果。 */
  text: string;
  /** 本段实际采用的要求来源标签。 */
  sources: string[];
  /** 本段实际采用的用户消息 ID（有效要求据此绑定到真实用户原话）。 */
  messageIds: string[];
  /** 会话内可识别的用户文字消息数（不含已删除消息）。 */
  totalMessages: number;
  /** 本段实际摘录的消息数。 */
  includedMessages: number;
  /** 对象级覆盖结果：同一对象只保留最新有效要求，较早内容标记为已失效。 */
  objectOverrides?: RequirementObjectOverride[];
  /** 短摘要：只用于展示或节省摘要空间，不参与执行、交付判断、评审失效或授权判断。 */
  digest: string;
  /** 服务端按用户最新明确文字解析的视频执行要求；未明确要求时不填，继续沿用项目设置与默认流程。 */
  videoWorkflow?: VideoWorkflowRequirement;
};

export type VideoWorkflowRequirement = {
  framePolicy?: VideoFramePolicy;
  executionOrder?: "sequential" | "parallel";
  frameGenerationOrder?: "sequential" | "parallel";
  generationScope?: string;
  /** 对应字段最近一次来自用户文字的更新时间；用于和较晚的界面设置比较先后。 */
  framePolicyUpdatedAt?: number;
  executionOrderUpdatedAt?: number;
  frameGenerationOrderUpdatedAt?: number;
};

export type EffectiveRequirementInput = {
  /** 本轮请求的用户输入；会话尚未落盘该消息时用它补入。 */
  prompt: string;
  history: SessionManager;
  /** 重发历史消息时不要把它追加成新的最新要求。 */
  includeCurrentPrompt?: boolean;
  /** 当前 prompt 不是用户原话（子任务、对等 Agent 消息、系统恢复）时完全忽略它，不补入有效要求。 */
  ignorePrompt?: boolean;
  /** 运行中视频设置最近一次真正更新的时间；不晚于它的文字首尾帧要求由界面设置覆盖。 */
  videoSettingsUpdatedAt?: number;
  /** 本轮入口用户的输入时间；历史里已有更晚的真实用户消息时，初始 prompt 不能再被追加为“最新”。 */
  currentPromptAt?: number;
};

const truncationMark = "…（已截断）";

const modificationPattern = /(弃用|放弃|撤销|取消|不要|禁止|严禁|切勿|请勿|勿要|别再|别加|别添加|别出现|别带|别放|别写|别配|别打|不再|不得|不能|不用|无需|不需要|不加|不添加|不带|不出现|不含|不写|不配|不打|不生成|不准|不许|避免|杜绝|改用|换成|改为|改成|修改|替换|去除|去掉|删掉|删除|改回|恢复成|停止|关掉|关闭|禁用|abandon|replace|remove|no longer|instead|forbid|disable|\bno\s+(?:subtitles?|captions?|watermarks?|text|titles?|music|audio|bgm|voice-?over|narration|logo)\b|\bwithout\s+(?:subtitles?|captions?|text|watermarks?|titles?|music|audio|bgm|logo)\b|\b(?:don'?t|do\s+not|must\s+not|never|avoid)\b(?:\s+[a-z-]+){0,4}\s+(?:subtitles?|captions?|watermarks?|text|titles?|music|audio|bgm|logo)\b)/i;

/** 明确修改、撤销、禁止类要求；与事实卡、评审共用的唯一判定。 */
export function isRequirementModification(value: string) {
  return modificationPattern.test(value);
}

/** 只表达“继续/确认”而不带新要求的输入；不能覆盖原始目标。 */
export function isContinuationOnlyRequirement(value: string) {
  const compact = value.replace(/\s+/g, "").replace(/[。.!！,，、;；:：]/g, "");
  if (!compact) return true;
  if (/^继续(制作)?(请)?(接着)?(完成)?(这轮|本轮)?(制作|任务)?$/.test(compact)) return true;
  return /^(好的?|可以|行|嗯|好|重新生成(一下)?|重试(一下)?|开始(制作)?|确认|ok|okay|收到|没问题|就这样|按这个来|继续吧)$/i.test(compact);
}

/**
 * 服务端合成的非用户原话 prompt（自动恢复、无人值守续轮等）不能进入有效要求或验收依据。
 * 只按服务端固定前缀识别；用户正常输入不依赖该判定。
 */
export function isServerSyntheticPrompt(value: string) {
  const text = value.trimStart();
  return /^(?:系统恢复(?:事件)?[:：]|【系统恢复|【无人值守|【回到主画布|【备选方案义务|##\s*当前有效用户要求)/.test(text);
}

// 首尾帧/参考图策略区分显式指定与泛化默认：否定首帧、指定首尾帧、纯文字/多图参考/参考图直出等是显式策略，
// 单独的“图生视频”只是默认仅首帧的弱信号；显式策略优先于弱信号，泛化“图生视频”不能覆盖同一条消息里的显式要求。
const videoFrameStrategySignal = /(?:首帧|尾帧|第一帧|最后一帧|文生视频|图生视频|参考模式|多图参考|(?:参考图|参考图片|角色图|场景图|素材图|多图)[^，。；]{0,12}(?:生成|做|制作|出)?视频|(?:first|start(?:ing)?|initial|opening|last|end(?:ing)?|final|closing)\s*frame|text[-\s]?(?:to|2)[-\s]?video|image[-\s]?(?:to|2)[-\s]?video|img2video|\bi2v\b|\bt2v\b|reference\s*mode|multi(?:ple)?[-\s]?image\s*reference|(?:reference|scene|character)[-\s]*(?:image|photo)s?[^,.;]{0,30}video)/i;
const videoFirstFrameSignal = /(?:首帧|第一帧|(?:first|start(?:ing)?|initial|opening)\s*frame)/i;
const videoLastFrameSignal = /(?:尾帧|最后一帧|(?:last|end(?:ing)?|final|closing)\s*frame)/i;
const videoReferenceMaterialSignal = /(?:参考图|参考图片|角色图|场景图|素材图|角色参考图?|场景参考图?|参考素材|\breference|\bcharacter\s+(?:image|images|photo|photos|reference)|scene\s+(?:image|images|photo|photos)|multi(?:ple)?[-\s]?image|image\s+references?)/i;
const videoBothFramesSignal = /(?:首尾帧|第一帧[^，。；]{0,16}最后一帧|最后一帧[^，。；]{0,16}第一帧|(?:首帧|第一帧)[^，。；]{0,6}(?:和|与|及|、|跟)[^，。；]{0,6}(?:尾帧|最后一帧)|(?:first|start(?:ing)?|initial|opening)\s*(?:frame)?\s*(?:and|&|\+|to|-)\s*(?:the\s+)?(?:last|end(?:ing)?|final|closing)\s*(?:frame)?s?|(?:last|end(?:ing)?|final|closing)\s*(?:frame)?\s*(?:and|&|\+|to|-)\s*(?:the\s+)?(?:first|start(?:ing)?|initial|opening)\s*(?:frame)?s?)/i;
const videoGenerationActionSignal = /(?:图生视频|(?:生成|做|制作|出|导出|渲染|重做|重新生成)[^，。；,.;]{0,12}(?:视频|短片|成片)|image[-\s]?(?:to|2)[-\s]?video|img2video|\bi2v\b|(?:generate|make|create|produce|render|do)[^,.;]{0,20}\bvideo\b)/i;
const videoOrderSignal = /(?:逐段|串行|并行|批量(?:生成|制作)?|同时(?:生成|做|制作)|一起(?:生成|做|制作)|一并(?:生成|做|制作)|依次(?:生成|制作)?|按(?:分镜)?顺序(?:生成|制作)?|提前(?:生成|制作|做)|预生成|一次(?:性)?(?:生成|做完)|全部(?:一起)?(?:生成|做完)|无需等待上一段|不用等上一段)/;
const videoScopeSignal = /(?:只|仅|先)[^。；]{0,12}(?:制作|生成|做|出|完成|保留)[^。；]{0,24}(?:前|第)[一二三四五六七八九十\d]+(?:个|段|集|条|镜)/;
function videoWorkflowClauses(text: string) {
  return text.split(/[。！？!?；;\n]+/).flatMap(sentence => sentence.split(/[，,]+/).map(clause => clause.trim()).filter(Boolean));
}

type VideoFramePolicyStrength = "frame" | "reference" | "default";
type VideoFramePolicySignal = { policy: VideoFramePolicy; strength: VideoFramePolicyStrength };

function framePolicySignal(policy: VideoFramePolicy, strength: VideoFramePolicyStrength): VideoFramePolicySignal {
  return { policy, strength };
}

function parseVideoFramePolicyClause(clause: string): VideoFramePolicySignal | undefined {
  if (!videoFrameStrategySignal.test(clause)) return undefined;
  const compact = clause.replace(/\s+/g, "");
  const firstFrame = videoFirstFrameSignal.test(clause);
  const lastFrame = videoLastFrameSignal.test(clause);
  const references = videoReferenceMaterialSignal.test(clause);
  // ACT: 明确指定/否定首尾帧与参考图模式是显式策略；用现成参考图直出视频是参考模式；单独的“图生视频”只是默认首帧的弱信号。
  if (/(?:不要|不用|不使用|禁止|取消|别)[^，。；]{0,6}图生视频/.test(compact)
    || /\b(?:no|not|without|don't|do not|avoid|stop|skip|never)\b[^,.;]{0,24}\b(?:image[-\s]?(?:to|2)[-\s]?video|img2video|i2v)\b/i.test(clause)) return framePolicySignal("none", "frame");
  if (/(?:不要|不用|不使用|禁止|取消|别)[^，。；]{0,6}(?:文生视频|多图参考|参考图?模式)/.test(compact)
    || /\b(?:no|not|without|don't|do not|avoid|stop|skip|never)\b[^,.;]{0,24}\b(?:text[-\s]?(?:to|2)[-\s]?video|t2v|multi(?:ple)?[-\s]?image\s*reference|reference\s*mode)\b/i.test(clause)) return framePolicySignal("first", "frame");
  if (/(?:不要|不用|不使用|禁止|取消|别)[^，。；]{0,8}(?:参考图|多图|素材图)[^，。；]{0,8}(?:生成|做|制作|当|作)[^，。；]{0,3}首帧/.test(compact)
    || /\b(?:no|not|without|don't|do not|avoid)\b[^,.;]{0,30}(?:reference|scene|character)[^,.;]{0,30}(?:generate|make|create|use|as|treat)[^,.;]{0,20}\b(?:first|start(?:ing)?|initial)\s*frame/i.test(clause)) return framePolicySignal("first", "frame");
  if (/(?:不要|不用|不使用|禁止|取消|别)[^，。；]{0,8}(?:用|使用)?[^，。；]{0,8}(?:参考图|多图)[^，。；]{0,8}(?:生成|做|制作)?视频/.test(compact)
    || /\b(?:no|not|without|don't|do not|avoid)\b[^,.;]{0,30}(?:reference|scene|character|multi(?:ple)?[-\s]?image)[^,.;]{0,30}\bvideo\b/i.test(clause)) return framePolicySignal("first", "frame");
  if (references && videoGenerationActionSignal.test(clause) && !firstFrame && !lastFrame && !/关键帧|keyframe/i.test(clause)) return framePolicySignal("none", "reference");
  if (/(?:不要|不用|无需|不需要|禁止|取消|别|不生成|不做|不锁(?:定)?|无|不想|不想要|不希望|不打算|不要再)[^，。；]{0,6}首帧/.test(compact)
    || /(?:文生视频|纯文字生成视频|纯文生视频|多图参考|参考图?模式)/.test(compact)
    || /\b(?:no|not|without|don't|do not|never|avoid|skip|needn't|need not)\b[^,.;]{0,30}\b(?:first|start(?:ing)?|initial|opening)\s*frame/i.test(clause)
    || /(?:text[-\s]?(?:to|2)[-\s]?video|t2v|multi(?:ple)?[-\s]?image\s*reference|reference\s*mode)/i.test(clause)) return framePolicySignal("none", "frame");
  if (/(?:不要|不用|无需|不需要|禁止|取消|别)[^，。；]{0,6}(?:首尾帧|尾帧)/.test(compact)
    || /\b(?:no|not|without|don't|do not|never|avoid|skip|needn't|need not)\b[^,.;]{0,24}\b(?:last|end(?:ing)?|final|closing)\s*frame/i.test(clause)) return framePolicySignal("first", "frame");
  if (videoBothFramesSignal.test(clause)) return framePolicySignal("firstLast", "frame");
  if (/(?:仅|只|只用|只需|只锁(?:定)?|默认|单图)[^，。；]{0,8}首帧|首帧图生视频/.test(compact)
    || /\b(?:only|just|default|single[-\s]?image)\b[^,.;]{0,20}\b(?:first|start(?:ing)?|initial|opening)\s*frame/i.test(clause)
    || /(?:首帧|first\s*frame)[^，。；,.;]{0,12}(?:图生视频|image[-\s]?(?:to|2)[-\s]?video)/i.test(clause)) return framePolicySignal("first", "frame");
  if (firstFrame && (/(?:生成|制作|做|出|先做|先生成|重做|重新生成|补|拍|作为|当|是|为|用|使用|锁定|只要)[^，。；]{0,8}(?:一[张个])?(?:首帧|第一帧)/.test(compact)
    || /(?:首帧|第一帧)[^，。；]{0,8}(?:用|是|为|取自|来自|作为|当)/.test(compact)
    || /\b(?:generate|make|create|produce|render|need|lock|use)\b[^,.;]{0,24}\b(?:first|start(?:ing)?|initial|opening)\s*frame/i.test(clause))) return framePolicySignal("first", "frame");
  if (/(?:图生视频|image[-\s]?(?:to|2)[-\s]?video|img2video|\bi2v\b)/i.test(clause) && !/首尾帧/.test(compact)) return framePolicySignal("first", "default");
  return undefined;
}

/** 同一条消息是否明确把现有场景图/角色参考图当输入直出视频（没有提到首帧/尾帧），用于判断泛化“图生视频”的上下文。 */
function messageUsesReferenceInput(text: string) {
  if (!videoReferenceMaterialSignal.test(text)) return false;
  if (videoFirstFrameSignal.test(text) || videoLastFrameSignal.test(text)) return false;
  const compact = text.replace(/\s+/g, "");
  if (/(?:不要|不用|不使用|无需|不需要|禁止|别)[^，。；]{0,10}(?:用|使用|参考)?[^，。；]{0,4}(?:参考图|参考图片|角色图|场景图|素材图)/.test(compact)) return false;
  if (/(?:参考图|参考图片|角色图|场景图|素材图)[^，。；]{0,6}(?:去掉|去除|删除|删掉|移除|不用|不要|取消)/.test(compact)) return false;
  if (/\b(?:without|no|don't|do not|avoid)\b[^,.;]{0,16}(?:reference|character\s+(?:image|reference)|scene\s+(?:image|photo))/i.test(text)) return false;
  return true;
}

function parseVideoExecutionOrder(clause: string, messageHasVideo: boolean): VideoWorkflowRequirement["executionOrder"] {
  if (!videoOrderSignal.test(clause)) return undefined;
  if (!messageHasVideo) return undefined;
  if (!/(?:视频|片段|镜头|分镜|首帧|尾帧|成片|制作)/.test(clause) && /(?:角色|场景|道具|资产|参考图|图片|素材|母版)/.test(clause)) return undefined;
  if (/(?:不要|不能|禁止|别|无需|不用|不必)[^，。；]{0,8}(?:并行|批量|同时|一起|一并|一次性|全部|提前|预生成|一次(?:性)?生成)/.test(clause)) return "sequential";
  if (/(?:不必|无需|不用|不要)[^，。；]{0,4}(?:逐段|串行|按顺序)/.test(clause)) return "parallel";
  if (/(?:逐段|串行|逐镜|依次(?:生成|制作)?|按(?:分镜)?顺序(?:生成|制作)?|先[^，。；]{0,12}再[^，。；]{0,12}(?:下一段|下一镜|下个片段))/.test(clause)) return "sequential";
  if (/(?:并行|同时(?:生成|做|制作)|一起(?:生成|做|制作)|一并(?:生成|做|制作)|批量(?:生成|制作)?|一次(?:性)?(?:生成|做完)|全部(?:一起)?(?:生成|做完)|提前(?:生成|制作|做)|预生成|无需等待上一段|不用等上一段)/.test(clause)) return "parallel";
  return undefined;
}

/** 只把“前/第 N 段”或多段上限识别为局部交付范围；“只做一个完整成片/一个视频”仍是全量交付。 */
function partialGenerationScope(clause: string) {
  if (!/(?:视频|片段|镜头|分镜|成片)/.test(clause)) return undefined;
  if (/[?？]|不要|不用|无需|不必|不能|禁止|别|暂不|先不|不做|不生成|取消/.test(clause)) return undefined;
  if (!/(?:只|仅|先|前)/.test(clause) || !/(?:制作|生成|做|出|完成|保留)/.test(clause)) return undefined;
  for (const match of clause.matchAll(/(前|第)?([一二两三四五六七八九十\d]+)(?:个|段|集|条|镜)(?:视频|片段|镜头)?/g)) {
    const count = parseRequirementCount(match[2]);
    if (match[1] || count !== undefined && count > 1) return clause;
  }
  return undefined;
}

function fullDeliveryRequested(clause: string) {
  if (!/(?:视频|片段|镜头|分镜|成片|导出)/.test(clause) || /[?？]|不要|不用|无需|不必|不能|禁止|别|暂不|先不|不做|不生成|取消/.test(clause)) return false;
  if (/(?:完整成片|整片|全片)/.test(clause)) return true;
  return /(?:全部|所有|剩余|其余|剩下)[^，。；]{0,12}(?:镜头|片段|视频)?[^，。；]{0,8}(?:做完|完成|生成|制作|导出|交付)/.test(clause)
    || /(?:做完|完成|生成|制作|导出|交付)[^，。；]{0,12}(?:全部|所有|整片|全片|剩余|其余|剩下)/.test(clause);
}

/**
 * 只解析用户原话中明确改变视频流程的语句；普通“制作首帧/生成下一段”不构成覆盖，仍走系统默认。
 * 同一类要求按出现顺序取最后一条；首尾帧策略在消息内以显式指定/否定优先于泛化“图生视频”，
 * 跨消息以最新显式策略为准，单独“图生视频”只在用户从未明确指定帧策略时作为默认。
 * 生成范围作为当前交付边界保留，不扩大成片数量。
 */
export function resolveVideoWorkflowRequirement(texts: readonly string[], timestamps: readonly number[] = []): VideoWorkflowRequirement {
  const result: VideoWorkflowRequirement = {};
  const conversationHasVideo = texts.some(text => /(?:视频|片段|镜头|分镜|首帧|尾帧|成片|前[一二三四五六七八九十\d]+(?:段|个|镜|集|条))/.test(text));
  let explicitFramePolicy: { policy: VideoFramePolicy; at: number } | undefined;
  let defaultFramePolicy: { policy: VideoFramePolicy; at: number } | undefined;
  for (const [index, text] of texts.entries()) {
    if (!text.trim() || isContinuationOnlyRequirement(text)) continue;
    const at = timestamps[index] ?? 0;
    const messageHasVideo = /(?:视频|片段|镜头|分镜|首帧|尾帧|成片|前[一二三四五六七八九十\d]+(?:段|个|镜|集|条))/.test(text)
      || (conversationHasVideo && videoOrderSignal.test(text) && !/(?:文件|代码|脚本|表格|图片|图像|文档|音频|素材|角色|场景|道具)/.test(text));
    let frameExplicit: VideoFramePolicySignal | undefined;
    let referenceExplicit: VideoFramePolicySignal | undefined;
    let frameDefault: VideoFramePolicySignal | undefined;
    for (const clause of videoWorkflowClauses(text)) {
      const framePolicy = parseVideoFramePolicyClause(clause);
      if (framePolicy?.strength === "frame") frameExplicit = framePolicy;
      else if (framePolicy?.strength === "reference") referenceExplicit = framePolicy;
      else if (framePolicy) frameDefault = framePolicy;
      const executionOrder = parseVideoExecutionOrder(clause, messageHasVideo);
      if (executionOrder) {
        const frameOnly = /(?:首帧|关键帧)/.test(clause) && !/(?:视频|成片)/.test(clause);
        if (frameOnly) {
          result.frameGenerationOrder = executionOrder;
          result.frameGenerationOrderUpdatedAt = at;
        } else {
          result.executionOrder = executionOrder;
          result.executionOrderUpdatedAt = at;
          delete result.frameGenerationOrder;
          delete result.frameGenerationOrderUpdatedAt;
        }
      }
      if (fullDeliveryRequested(clause)) {
        delete result.generationScope;
      } else {
        const scope = partialGenerationScope(clause);
        if (scope) result.generationScope = scope.length > 160 ? `${scope.slice(0, 159)}…` : scope;
      }
    }
    // ACT: 同一条消息里明确否定/指定首尾帧优先于泛化“图生视频”；“直接用现有参考图直出视频”的上下文里，泛化“图生视频”按参考模式处理。
    if (!frameExplicit && !referenceExplicit && messageUsesReferenceInput(text)
      && (frameDefault || videoGenerationActionSignal.test(text))) referenceExplicit = framePolicySignal("none", "reference");
    const messageFramePolicy = frameExplicit ?? referenceExplicit ?? frameDefault;
    if (messageFramePolicy) {
      if (messageFramePolicy.strength === "default") defaultFramePolicy = { policy: messageFramePolicy.policy, at };
      else explicitFramePolicy = { policy: messageFramePolicy.policy, at };
    }
  }
  const framePolicy = explicitFramePolicy ?? defaultFramePolicy;
  return {
    ...(framePolicy ? { framePolicy: framePolicy.policy, framePolicyUpdatedAt: framePolicy.at } : {}),
    ...result,
  };
}

function renderVideoWorkflowRequirement(requirement: VideoWorkflowRequirement) {
  const lines: string[] = [];
  if (requirement.framePolicy) {
    lines.push(`首尾帧策略=${requirement.framePolicy === "first" ? "仅首帧" : requirement.framePolicy === "firstLast" ? "首尾帧" : requirement.framePolicy === "none" ? "不额外制作首尾帧" : "自动判断"}`);
  }
  if (requirement.executionOrder) lines.push(`生成顺序=${requirement.executionOrder === "parallel" ? "用户明确允许并行/批量" : "按分镜逐段串行"}`);
  if (requirement.frameGenerationOrder) lines.push(`首帧生成顺序=${requirement.frameGenerationOrder === "parallel" ? "用户明确允许并行/预生成" : "按分镜逐段串行"}`);
  if (requirement.generationScope) lines.push(`交付范围=${requirement.generationScope}`);
  return lines.length ? `【服务端解析的视频执行要求｜用户最新明确文字】\n${lines.join("；")}` : "";
}

export type RequirementObjectOverride = {
  /** 被修改/撤销的对象（如 参考图、字幕、镜头三）。 */
  object: string;
  /** 最新且仍有效的要求原话窗口。 */
  current: string;
  /** 已被后续修改覆盖的较早要求窗口（仅留痕，不再作为有效指令）。 */
  superseded: string[];
  /** 禁止仍有效时，之后出现的同对象普通描述：在明确解除禁止前不生效，也不能覆盖禁止。 */
  deferred?: string[];
  /** 用户明确解除较早禁止的原话（如“可以加字幕”）；仅此时才允许让较早禁止失效。 */
  lifted?: string;
};

export type RequirementSupersededClause = { object: string; clause: string };

export type RequirementOverrideResolution = {
  overrides: RequirementObjectOverride[];
  /** 候选消息下标 → 被后续修改覆盖的对象。 */
  supersededSources: Map<number, string[]>;
  /** 候选消息下标 → 仅该消息中被覆盖的具体子句（子句粒度，不否定整条消息）。 */
  supersededClauses: Map<number, RequirementSupersededClause[]>;
  /** 候选消息下标 → 因同对象禁止仍有效而暂不生效的子句。 */
  deferredClauses: Map<number, RequirementSupersededClause[]>;
};

function clauseDelimiterPattern() {
  return /[，,]/;
}

/** 从一句用户原话里识别会被后续修改覆盖的对象；无对象或非指派句返回空数组。 */
function requirementObjectsOfSentence(sentence: string): string[] {
  if (!sentence.trim()) return [];
  const modification = isRequirementModification(sentence);
  const assignment = modification || /(?:使用|采用|用|改为|改成|换成|改用|需要|加入|增加|延长|缩短|设为|设置|作为|必须|要求|禁止|不要|不能|不用|别|不添加|不加|去掉|删除|取消|恢复|制作|做成|做|生成|出片|给|可以|允许|开启|启用|保留|加上|加回|补上|放在|放置|位于|摆在|移到|挪到|对齐|字号|字体|大小|颜色|样式|调大|调小|放大|缩小|加粗|显示在|出现在|变白|变黑|变亮|变暗|穿|身着|身穿|居中|底部|顶部|中间|角落|半透明|透明度|淡化|变淡|小一点|大一点|倾斜|旋转|阴影|描边|高亮|文字|logo|角标|白色|黑色|红色|黄色|蓝色|绿色|灰色|金色|粉色|紫色)/i.test(sentence);
  const objects: string[] = [];
  const add = (object: string) => { if (!objects.includes(object)) objects.push(object); };
  if (assignment) {
    if (/字幕|subtitles?|captions?|文字|texts?/i.test(sentence)) add("字幕");
    if (/水印|watermarks?|\blogo\b|logotype|角标|台标|徽标/i.test(sentence)) add("水印");
    if (/片尾文字|片尾|片头文字|片头/.test(sentence)) add("片尾文字");
    if (/背景音乐|配乐|\bbgm\b/i.test(sentence)) add("背景音乐");
    if (/环境音/.test(sentence)) add("环境音");
    if (/参考图|图\s*[A-Za-z0-9](?![A-Za-z0-9])/.test(sentence)) add("参考图");
    if (/画幅|\b\d+\s*[:：]\s*\d+\b|横屏|竖屏|分辩率|分辨率/.test(sentence)) add("画幅");
    if (/服装|衣服|服饰|穿着|身穿|身着|穿(?:红|蓝|白|黑|绿|黄|紫|灰|古装|现代|汉服)/.test(sentence)) add("服装");
    // ACT: 镜头只有出现明确的修改/调整语义才进入对象覆盖；长消息里反复出现的“镜头N使用中景”
    // 这类原始描述不能反过来覆盖“镜头N需要调整节奏”的真实指令，也避免生成十几个伪覆盖对象。
    if (modification || /(?:改为|改成|换成|改用|替换|去掉|去除|删除|移除|增加|加入|延长|缩短|调整|改回|设为|设置|禁用|禁止|不要|取消|重拍|重做)/.test(sentence)) {
      for (const match of sentence.matchAll(/镜头\s*([一二三四五六七八九十\d]+)/g)) add(`镜头${match[1]}`);
    }
  }
  if (/(?:主角|主人公)\s*(?:是|为|换成|改成|改为|选|用)/.test(sentence)) add("主角");
  if (/场景\s*(?:改为|改成|换成|用|是|为)/.test(sentence)) add("场景");
  if (videoFrameStrategySignal.test(sentence) && (modification || /(?:只|仅|默认|单图|文生视频|图生视频|参考图?模式|首尾帧)/.test(sentence))) add("首尾帧策略");
  if (videoOrderSignal.test(sentence) && /(?:视频|片段|镜头|分镜|首帧|尾帧|制作)/.test(sentence)) add("生成顺序");
  if (videoScopeSignal.test(sentence) && /(?:视频|片段|镜头|分镜|成片)/.test(sentence)) add("生成范围");
  // ACT: 只有出现多方案意图/数量/取消/只做一个/仅给方案的分句才归入“多方案数量与授权”；单说“全部制作”不算改授权。
  if (multiOutputPositive.test(sentence) || multiOutputNegation.test(sentence) || noAllProduction.test(sentence)
    || singleOutputOnly.test(sentence) || plansOnly.test(sentence)) add("多方案数量与授权");
  return objects;
}

function objectTermPattern(object: string): RegExp {
  switch (object) {
    case "字幕": return /字幕|subtitles?|captions?|文字|texts?/i;
    case "水印": return /水印|watermarks?|\blogo\b|logotype|角标|台标|徽标/i;
    case "片尾文字": return /片尾文字|片尾|片头文字|片头/;
    case "背景音乐": return /背景音乐|配乐|\bbgm\b/i;
    case "环境音": return /环境音/;
    case "参考图": return /参考图|图\s*[A-Za-z0-9](?![A-Za-z0-9])/;
    case "画幅": return /画幅|\d+\s*[:：]\s*\d+|横屏|竖屏|分辩率|分辨率/;
    case "服装": return /服装|衣服|服饰|穿着|身穿|身着|穿[^，。；;\n]{0,6}(?:衣|装|服|袍|裙|裤)/;
    case "主角": return /主角|主人公/;
    case "场景": return /场景/;
    case "首尾帧策略": return videoFrameStrategySignal;
    case "生成顺序": return videoOrderSignal;
    case "生成范围": return videoScopeSignal;
    default: {
      const shot = /^镜头(.+)$/.exec(object)?.[1];
      return shot ? new RegExp(`镜头\\s*${shot}(?![一二三四五六七八九十\\d])`) : /$a/;
    }
  }
}

const objectStyleOrQuality = /(?:重叠|遮挡|超出|越界|错位|错别字|漏字|闪烁|抖动|不清晰|模糊|不自然|不一致|不同步|太慢|太快|字号|字体|颜色|样式|位置|居中|底部|顶部|中间|角落|右下|左下|右上|左上|描边|阴影|时长|背景色|透明度|半透明|清晰度|淡化|变淡|小一点|大一点|调大|调小|放大|缩小|加粗|倾斜|旋转|放在|放到|摆在|移到|挪到|显示|先|暂时|临时)/;
const objectDegreeNegative = /(?:不要|别|不能|不得|不太|不要过于|别太)[^，。；;\n]{0,4}(?:太|过|很|特别|过于|那么|这么|大|小|长|短|多|少|亮|暗|快|慢|高|低|频繁|明显|突兀)/;
const objectReplacementPattern = /(?:改用|换成|改为|改成|替换为|替换成|换为|用[^，。；;\n]{1,24}(?:替代|代替|替换))/;

/** 该子句是否在禁止/移除这一对象（如“禁止添加字幕”“不要出现水印”“千万别加字幕”）。 */
export function clauseProhibitsObject(clause: string, object: string): boolean {
  const term = objectTermPattern(object);
  if (!term.test(clause)) return false;
  // ACT: 疑问/商量句（“需不需要保留？”“要不要字幕？”）不是禁止，也不是解除/指令。
  if (/[?？]|需不需要|要不要|是否可以|能不能|可不可以|该不该|是否/.test(clause)) return false;
  // ACT: “不要删除/别移除这张参考图”是在保护素材，不是禁止使用该对象；必须早于删除类否定判断。
  if (/(?:不要|别|不能|不得|不准|不许|避免|勿|请不要|千万别)[^，。；;\n]{0,8}?(?:删除|删掉|删了|删去|删|移除|去掉|去除|撤掉|丢弃)/.test(clause)) return false;
  // “取消禁止字幕/解除水印限制/不再禁止…”是在解除禁止，不是新增禁止。
  if (/(?:取消|解除|撤销|停止|结束|不再)[^，。；;\n]{0,8}?(?:禁止|限制|屏蔽|禁用)/.test(clause)) return false;
  if (objectDegreeNegative.test(clause) || objectStyleOrQuality.test(clause)) return false;
  // “弃用图 A，改用图 B”是替换到新素材，不是永久禁止参考图；按普通修改处理。
  if (objectReplacementPattern.test(clause)) return false;
  const text = clause.replace(/\s+/g, "");
  const negation = "(?:禁止|严禁|请不要|请勿|切勿|勿要|不要|不能|不得|不准|不许|不允许|不用|无需|不需要|不加|不添加|不出现|不显示|不含|不配|不打|不写|不生成|避免|杜绝|去掉|去除|删除|删掉|移除|关闭|关掉|禁用|取消|放弃|弃用|别再|别加|别添加|别出现|别带|别放|别写|别配|别打|别弄|不要弄|不再|没有|无|别)";
  const src = term.source;
  return new RegExp(`${negation}[^，。；;\\n]{0,10}?(?:${src})`, "i").test(text)
    || new RegExp(`(?:${src})[^，。；;\\n]{0,6}?${negation}`, "i").test(text);
}

/** 该子句是否明确解除/取消了之前的禁止，或明确要求重新加入该对象。 */
export function clauseLiftsObjectProhibition(clause: string, object: string): boolean {
  const term = objectTermPattern(object);
  if (!term.test(clause)) return false;
  if (clauseProhibitsObject(clause, object)) return false;
  // 明确取消此前的禁止（“取消禁止字幕/解除水印限制/不再禁止…”）是解除，不受后面的否定词黑名单影响。
  if (/(?:取消|解除|撤销|停止|结束|放开|不再)[^，。；;\n]{0,8}?(?:禁止|限制|屏蔽|禁用)/.test(clause)) return true;
  // 样式/位置/程度/疑问/暂缓类描述不是明确解除禁止；例如“字幕可以调大一点”“水印可以放角落”“字幕需要保留吗？”。
  if (objectStyleOrQuality.test(clause)) return false;
  if (/[?？]/.test(clause) || /(?:不要|不用|不需要|不能|不得|别|禁止|严禁|切勿|请勿|勿|不准|不许|避免|去掉|去除|删除|删掉|移除|关闭|关掉|停用|先|暂|暂时|临时)/.test(clause)) return false;
  // ACT: “需要字幕/加上字幕更好”只是软偏好或建议，不等于明确解除既有禁止；保留禁止并挂起该描述。
  if (/(?:更好|也行|也可以|建议|或许|可能|最好|试试|一下|再说|无所谓)/.test(clause)) return false;
  const text = clause.replace(/\s+/g, "");
  const src = term.source;
  const enable = "(?:可以|允许|恢复|开启|启用|打开|保留|加回|补上|重新(?:添加|开启|启用|加上|使用|显示))";
  if (new RegExp(`${enable}[^，。；;\\n]{0,10}?(?:${src})`, "i").test(text)) return true;
  if (new RegExp(`(?:${src})[^，。；;\\n]{0,8}?(?:可以保留|允许保留|可以开启|可以启用|可以加回|可以补上|不要删|别删|不能去掉|可以有|恢复|重新出现)`, "i").test(text)) return true;
  if (new RegExp(`(?:不要|别|无需)[^，。；;\\n]{0,4}?(?:删除|去掉|移除|取消|关掉|关闭)[^，。；;\\n]{0,6}?(?:${src})`, "i").test(text)) return true;
  return false;
}

function normalizeOverrideClause(value: string) {
  return value
    .replace(/\s+/g, "")
    .replace(/^第[一二三四五六七八九十\d]+[轮条步][：:]/, "")
    .replace(/^[A-Za-z]第\d+条制作细节[：:]/, "")
    .replace(/[。.!！；;，,]+$/g, "");
}

function cleanRequirementSentence(sentence: string) {
  return sentence.replace(/^第\s*[一二三四五六七八九十\d]+\s*[轮条步][：:]\s*/, "").trim();
}

function clauseMentionsObject(clause: string, object: string) {
  return requirementObjectsOfSentence(clause).includes(object);
}

function requirementClauseOf(sentence: string, object: string) {
  const clauses = sentence.split(clauseDelimiterPattern()).map(item => item.trim()).filter(Boolean);
  for (let index = 0; index < clauses.length; index++) {
    const clause = clauses[index]!;
    if (!clauseMentionsObject(clause, object)) continue;
    let text = clause;
    for (let next = index + 1; next < clauses.length; next++) {
      const candidate = clauses[next]!;
      if (/^(?:改用|换成|改为|改成|替换成|替换为|不要|禁止|别|不)/.test(candidate) && clauseMentionsObject(candidate, object)) text += `，${candidate}`;
      else break;
    }
    return text;
  }
  return sentence;
}

/**
 * 对象级覆盖：同一对象（参考图/字幕/镜头三/多方案授权…）以越靠后的用户原话为准，
 * 较早要求保留为已失效留痕，不能继续与最新要求并列为有效指令。
 * ACT: 禁止/否定要求（禁止字幕、不要水印）不能被之后的普通描述（字幕改白色、水印半透明）覆盖失效；
 * 只有明确解除禁止（可以加字幕、取消禁止字幕、恢复水印）才允许解除，且“继续/好的”不构成覆盖。
 */
export function resolveRequirementOverrides(texts: readonly string[]): RequirementOverrideResolution {
  const byObject = new Map<string, { source: number; clause: string }[]>();
  texts.forEach((text, source) => {
    if (isContinuationOnlyRequirement(text)) return;
    for (const sentence of sentencesOf(text)) {
      for (const object of requirementObjectsOfSentence(sentence)) {
        const clause = cleanRequirementSentence(requirementClauseOf(sentence, object));
        if (!clause) continue;
        const list = byObject.get(object) ?? [];
        if (!list.some(entry => entry.source === source && entry.clause === clause)) list.push({ source, clause });
        byObject.set(object, list);
      }
    }
  });
  const overrides: RequirementObjectOverride[] = [];
  const supersededSources = new Map<number, Set<string>>();
  const supersededClauses = new Map<number, RequirementSupersededClause[]>();
  const deferredClauses = new Map<number, RequirementSupersededClause[]>();
  type ClauseEntry = { source: number; clause: string };
  const addClause = (map: Map<number, RequirementSupersededClause[]>, entry: ClauseEntry, object: string) => {
    const list = map.get(entry.source) ?? [];
    if (!list.some(item => item.object === object && item.clause === entry.clause)) list.push({ object, clause: entry.clause });
    map.set(entry.source, list);
  };
  for (const [object, entries] of byObject) {
    if (entries.length < 2) continue;
    const superseded: ClauseEntry[] = [];
    const deferred: ClauseEntry[] = [];
    const markSuperseded = (entry: ClauseEntry | undefined) => {
      if (!entry) return;
      if (!superseded.some(item => item.source === entry.source && item.clause === entry.clause)) superseded.push(entry);
    };
    let current: ClauseEntry | undefined;
    let activeProhibition: ClauseEntry | undefined;
    let liftEntry: ClauseEntry | undefined;
    for (const entry of entries) {
      const prohibits = clauseProhibitsObject(entry.clause, object);
      // ACT: “可以加字幕/恢复字幕”这类解除语义只有在确有较早禁止时才作为解除；
      // 之前只是普通指派（如“请使用参考图 A”）时它仍是普通要求，不能误记为 lifted。
      const kind = prohibits
        ? "prohibition"
        : activeProhibition && clauseLiftsObjectProhibition(entry.clause, object)
          ? "lift"
          : "specify";
      if (kind === "prohibition") {
        // 新的禁止覆盖旧的普通描述/旧禁止；之前挂起的普通描述一并失效。
        if (activeProhibition) markSuperseded(activeProhibition);
        else markSuperseded(current);
        if (liftEntry) markSuperseded(liftEntry);
        for (const item of deferred) markSuperseded(item);
        deferred.length = 0;
        liftEntry = undefined;
        activeProhibition = entry;
        current = entry;
      } else if (kind === "lift") {
        if (activeProhibition) {
          markSuperseded(activeProhibition);
          activeProhibition = undefined;
          liftEntry = entry;
          if (deferred.length) {
            // 之前因禁止而暂不生效的同对象描述，在禁止被明确解除后取最新一条作为当前要求。
            for (const item of deferred.slice(0, -1)) markSuperseded(item);
            current = deferred[deferred.length - 1]!;
            deferred.length = 0;
          } else {
            current = entry;
          }
        } else {
          if (current && current !== liftEntry) markSuperseded(current);
          liftEntry = entry;
          current = entry;
          for (const item of deferred) markSuperseded(item);
          deferred.length = 0;
        }
      } else if (activeProhibition) {
        // 禁止仍然有效：后续普通描述不能覆盖它，只能挂起，等待明确解除禁止。
        if (!deferred.some(item => item.source === entry.source && item.clause === entry.clause)) deferred.push(entry);
      } else {
        if (current && current !== liftEntry) markSuperseded(current);
        current = entry;
      }
    }
    const normalizedCurrent = current ? normalizeOverrideClause(current.clause) : "";
    const uniqueSuperseded: string[] = [];
    for (const entry of superseded) {
      const key = normalizeOverrideClause(entry.clause);
      if (!key || key === normalizedCurrent) continue;
      if (normalizedCurrent.includes(key) || key.includes(normalizedCurrent)) continue;
      if (!uniqueSuperseded.includes(entry.clause)) uniqueSuperseded.push(entry.clause);
    }
    const uniqueDeferred: string[] = [];
    for (const entry of deferred) {
      const key = normalizeOverrideClause(entry.clause);
      if (!key || key === normalizedCurrent) continue;
      if (!uniqueDeferred.includes(entry.clause)) uniqueDeferred.push(entry.clause);
    }
    if (!current) continue;
    const lifted = liftEntry && !superseded.some(item => item.source === liftEntry!.source && item.clause === liftEntry!.clause)
      ? liftEntry.clause
      : undefined;
    if (!uniqueSuperseded.length && !uniqueDeferred.length && !lifted) continue;
    overrides.push({
      object,
      current: current.clause,
      superseded: uniqueSuperseded,
      ...(uniqueDeferred.length ? { deferred: uniqueDeferred } : {}),
      ...(lifted ? { lifted } : {}),
    });
    for (const entry of superseded) {
      const key = normalizeOverrideClause(entry.clause);
      if (!key || key === normalizedCurrent || normalizedCurrent.includes(key) || key.includes(normalizedCurrent)) continue;
      addClause(supersededClauses, entry, object);
      const set = supersededSources.get(entry.source) ?? new Set<string>();
      set.add(object);
      supersededSources.set(entry.source, set);
    }
    for (const entry of deferred) {
      const key = normalizeOverrideClause(entry.clause);
      if (!key || key === normalizedCurrent) continue;
      addClause(deferredClauses, entry, object);
    }
  }
  // 同一对象只保留最明确的比较顺序，按对象首次出现顺序稳定输出。
  return {
    overrides,
    supersededSources: new Map([...supersededSources].map(([source, objects]) => [source, [...objects]])),
    supersededClauses,
    deferredClauses,
  };
}

/** 事实卡/有效要求共用的子句级注释：只标注被覆盖或暂不生效的子句，不否定整条消息里仍有效的要求。 */
export function requirementOverrideNote(source: number, text: string | undefined, resolution: RequirementOverrideResolution): string {
  const superseded = [...new Set((resolution.supersededClauses.get(source) ?? []).map(item => item.clause))];
  const deferred = [...new Set((resolution.deferredClauses.get(source) ?? []).map(item => item.clause))];
  if (!superseded.length && !deferred.length) return "";
  const normalizedText = normalizeOverrideClause(text ?? "");
  const whole = superseded.length === 1 && !deferred.length && normalizedText === normalizeOverrideClause(superseded[0]!);
  if (whole) return "（已被后续修改覆盖，不作为有效指令）";
  const parts: string[] = [];
  if (superseded.length) parts.push(`其中「${superseded.join("」「")}」已被后续修改覆盖，仅作留痕，不作为有效指令`);
  if (deferred.length) parts.push(`其中「${deferred.join("」「")}」因同一对象禁止仍有效而暂不生效，仅在明确解除禁止后生效`);
  return `（${parts.join("；")}；本条其余要求仍有效）`;
}

function textOfContent(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(part => {
    if (!part || typeof part !== "object") return [];
    const value = part as { type?: unknown; text?: unknown };
    return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
  }).join("\n");
}

function cleanText(value: string) {
  return value.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function comparable(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function truncateRequirement(value: string, limit: number) {
  if (value.length <= limit) return { text: value, truncated: false };
  const available = Math.max(1, limit - truncationMark.length);
  const head = value.slice(0, available);
  const boundary = Math.max(head.lastIndexOf("。"), head.lastIndexOf("！"), head.lastIndexOf("？"), head.lastIndexOf("\n"));
  const cut = boundary > available * 0.55 ? head.slice(0, boundary + 1) : head;
  return { text: `${cut.trimEnd()}${truncationMark}`, truncated: true };
}

function sentencesOf(value: string) {
  // ACT: 并列连词连接的仍是两条独立指令；不拆开时“不要删除 A 且不要使用 B”的保护句会掩盖 B 的禁止。
  const sentences = value.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/g)?.map(item => item.trim()).filter(Boolean) ?? [value];
  return sentences.flatMap(sentence => sentence.split(/(?:并且|以及|同时|且)/).map(item => item.trim()).filter(Boolean));
}

const clauseDelimiters = new Set(["，", ",", "。", "！", "？", "!", "?", "；", ";", "\n"]);

type ModificationRange = { start: number; end: number };

/** 找出文本里所有修改/撤销/禁止规则的位置（按出现顺序，不重叠）。 */
function modificationRanges(value: string) {
  const ranges: ModificationRange[] = [];
  for (const match of value.matchAll(new RegExp(modificationPattern.source, "gi"))) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (end <= start) continue;
    if (ranges.some(item => start < item.end && end > item.start)) continue;
    ranges.push({ start, end });
  }
  return ranges;
}

function clauseAround(value: string, range: ModificationRange, from: number) {
  let left = range.start;
  while (left > from && !clauseDelimiters.has(value[left - 1]!)) left -= 1;
  let right = range.end;
  while (right < value.length && !clauseDelimiters.has(value[right]!)) right += 1;
  return { left: Math.max(left, from), right };
}

/**
 * 抽取文本里全部修改/撤销/禁止规则附近的窗口：优先取所在分句，分句过长时围绕规则词保留上下文；
 * 多条规则按原顺序用省略号拼接，输出不超过 limit。规则词本身优先于上下文。
 */
function modificationWindowText(value: string, limit: number, from = 0) {
  const ranges = modificationRanges(value).filter(range => range.end > from);
  if (!ranges.length || limit <= 0) return undefined;
  const windowsFor = (context: number) => {
    const windows: ModificationRange[] = [];
    for (const range of ranges) {
      const clause = clauseAround(value, range, from);
      const start = Math.max(clause.left, range.start - context);
      const end = Math.min(clause.right, range.end + context);
      const last = windows[windows.length - 1];
      if (last && start <= last.end) last.end = Math.max(last.end, end);
      else windows.push({ start, end });
    }
    return windows;
  };
  const render = (windows: ModificationRange[]) => {
    let text = "";
    windows.forEach((window, index) => {
      if (index > 0 || window.start > from) text += "…";
      text += value.slice(window.start, window.end);
    });
    if (windows.length && windows[windows.length - 1]!.end < value.length) text += "…";
    return text;
  };
  for (const context of [96, 64, 48, 32, 24, 16, 8, 4, 0]) {
    const text = render(windowsFor(context));
    if (text.length <= limit) return text;
  }
  // 规则词本身就超出预算时按原顺序保留能放下的规则词，不无限突破长度。
  const kept: ModificationRange[] = [];
  let length = 0;
  for (const range of ranges) {
    const extra = range.end - range.start + (kept.length ? 1 : 0);
    if (length + extra > limit) break;
    kept.push(range);
    length += extra;
  }
  if (!kept.length) return value.slice(ranges[0]!.start, Math.min(ranges[0]!.end, ranges[0]!.start + limit));
  const text = render(kept);
  return text.length <= limit ? text : text.slice(0, limit);
}

/** 长修改句只取修改/禁止规则附近窗口；句尾或句中多条规则都保留。 */
function modificationSnippet(sentence: string, limit: number) {
  if (sentence.length <= limit) return sentence;
  return modificationWindowText(sentence, limit) ?? sentence.slice(0, limit);
}

/** 修改/撤销类消息优先保留全部修改句，避免长消息尾部或中段的禁止要求被整段截掉。 */
function compactModification(value: string, limit: number) {
  if (value.length <= limit) return { text: value, truncated: false };
  const matched = sentencesOf(value).filter(isRequirementModification);
  if (!matched.length) {
    const window = modificationWindowText(value, limit);
    return { text: window ?? truncateRequirement(value, limit).text, truncated: true };
  }
  let perSentence = Math.max(32, Math.floor((limit - Math.max(0, matched.length - 1)) / matched.length));
  const build = (budget: number) => matched.map(sentence => modificationSnippet(sentence, budget));
  let snippets = build(perSentence);
  let text = snippets.join("…").trim();
  // 短句用不完预算时把余量分给被截断的长句，尽量多保留规则上下文。
  const spare = limit - text.length;
  const truncatedCount = snippets.filter((snippet, index) => snippet.length < matched[index]!.length).length;
  if (spare > 0 && truncatedCount) {
    const share = Math.floor(spare / truncatedCount);
    snippets = matched.map((sentence, index) => modificationSnippet(sentence,
      snippets[index]!.length < sentence.length ? snippets[index]!.length + share : snippets[index]!.length));
    text = snippets.join("…").trim();
  }
  const bounded = text.length > limit ? truncateRequirement(text, limit).text : text;
  return { text: bounded, truncated: true };
}

/** 供事实卡等复用：长消息按修改/禁止规则窗口压缩，与有效要求共用同一判定和抽取逻辑。 */
export function compactModificationRequirement(value: string, limit: number) {
  if (value.length <= limit) return { text: value, truncated: false };
  return compactModification(value, limit);
}

const countNumberChars = "二两三四五六七八九十";
const multiCountToken = `(?:\\d{1,2}|[${countNumberChars}]{1,2})`;
const anyCountToken = `(?:\\d{1,2}|[一二两三四五六七八九十]{1,2})`;

function parseRequirementCount(token: string | undefined): number | undefined {
  if (!token) return undefined;
  if (/^\d+$/.test(token)) {
    const value = Number(token);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (token === "十") return 10;
  if (token.length === 1) return digits[token];
  const tenIndex = token.indexOf("十");
  if (tenIndex < 0) return undefined;
  const before = tenIndex > 0 ? digits[token[0]!] ?? 0 : 1;
  const after = tenIndex + 1 < token.length ? digits[token[tenIndex + 1]!] ?? 0 : 0;
  return before * 10 + after;
}

const multiOutputPositive = new RegExp(
  `(?:备选(?:方案|版本|成片)?|方案对比|对比方案|多方案|多个方案|几个方案|几种方案|${multiCountToken}\\s*(?:个|种|套|版|支|份)\\s*[^，。；;\\n]{0,12}?(?:方案|版本|成片|备选|选项|片)|${multiCountToken}\\s*版(?!本)|多版|多个版本|几个版本|不同版本|不同风格方案|A\\/B\\s*(?:测试|方案|版本)?|方案选择|哪个方案|${multiCountToken}\\s*选一|给我(?:几|多|${multiCountToken})\\s*(?:个|种|套|版)\\s*[^，。；;\\n]{0,12}?(?:方案|版本)|出(?:几|${multiCountToken})\\s*版)`,
  "i",
);
// ACT: 用户明确否定/取消多方案或只做一个时，不能仅因文本里残留更早的“方案”字样就继续按旧数量制作。
const multiOutputNegation = new RegExp(
  `(?:不要|不用|不需要|禁止|取消|放弃|别再|不再|无需|不做|不搞|不建|不生成|不给|移除|去掉|删除|拒绝|别做|别弄|停止)[^。；;，,\\n]{0,16}?(?:多个|几个|多种|多套|多版|多个版本|备选|${multiCountToken}\\s*(?:个|种|套|版|支|份)\\s*(?:方案|版本|成片|备选|选项)|${multiCountToken}\\s*版|A\\/B|方案对比|多方案|方案选择|多版本|对比方案)`,
  "i",
);
const noAllProduction = /(?:不要|不用|不需要|无需|禁止|取消|放弃|别|不做|不制作|不全部|不全|不都)[^。；;，,\n]{0,12}?(?:全部|都|所有)[^。；;，,\n]{0,8}?(?:制作|做|生成|出片|输出|成片|做成)/i;
const singleOutputOnly = /(?:只|仅|先|就)\s*(?:做|制作|生成|出|保留|采用|选择|挑|要|使用)\s*(?:其中)?\s*(?:一|1)\s*(?:个|套|版|支|种|份)?|(?:选择|挑|采用|保留)\s*(?:其中)?\s*(?:一|1)\s*(?:个|套|版|支|种|份)/i;
const plansOnly = /(?:先|只)\s*(?:给|出|提供|列|说|看)[^。；;，,\n]{0,12}?(?:方案|思路|备选)[^。；;，,\n]{0,12}?(?:不|别|先不|暂不|无需)\s*(?:制作|做|生成|出片|输出)/i;
const multiProductionAuthorized = new RegExp(
  `(?:(?:全部|全都|统统|一律|每个|每套|每版|每支|每份|都|均|一起)[^。；;，,\\n]{0,16}?(?:制作|做成|做出|做出来|制成|出片|生成|做完|做成片|输出|落地|成片|做)`
  + `|(?:做|制作|生成|出|产出|输出|完成|弄)(?:出来)?[^。；;，,\\n]{0,12}?(?:${multiCountToken}|几|多)\\s*(?:个|种|套|版|支|份)?[^。；;，,\\n]{0,8}?(?:不同|备选|独立|单独)?\\s*(?:版本|方案|成片|片|套|支|种|份)`
  + `|(?:${multiCountToken}|几|多)\\s*(?:个|种|套|版|支|份)?[^。；;，,\\n]{0,8}?(?:不同|备选|独立|单独)?\\s*(?:版本|方案|成片|片|套|支|种|份)[^。；;，,\\n]{0,6}?(?:全部|都|均|每)[^。；;，,\\n]{0,6}?(?:做|制作|生成|出|产出|输出|完成|做成|成片)`
  + `|(?:${multiCountToken}|几|多)\\s*版(?!本)\\s*(?:全部|都|均)[^。；;，,\\n]{0,6}?(?:做|制作|生成|出|产出|输出|完成|成片))`,
  "i",
);
/** 从分句里取用户明确的方案/版本/成片数量；A/B 未写数字时按两版处理。 */
function requestedOutputCount(clause: string): number | undefined {
  let found: number | undefined;
  const patterns = [
    new RegExp(`(${anyCountToken})\\s*(?:个|种|套|支|份)\\s*[^，。；;\\n]{0,12}?(?:方案|版本|成片|备选|选项|片)`, "g"),
    new RegExp(`(${anyCountToken})\\s*版(?!本)`, "g"),
    new RegExp(`(${anyCountToken})\\s*(?:种|套)\\s*[^，。；;\\n]{0,12}?(?:方案|版本|风格|成片)`, "g"),
  ];
  for (const pattern of patterns) {
    for (const match of clause.matchAll(pattern)) {
      const value = parseRequirementCount(match[1]);
      if (value !== undefined && value >= 2 && value <= 20) found = value;
    }
  }
  if (found === undefined && /\bA\s*\/\s*B\b/i.test(clause)) found = 2;
  return found;
}

export type MultipleOutputRequirement = {
  /** 是否明确要求多个方案/版本，并授权全部真实制作。 */
  authorized: boolean;
  /** 用户明确提出的数量（2/3/4/5… 或 A/B 两版）；只说“多个/多版本”时为 undefined。 */
  requestedCount?: number;
  /** 本次允许的方案/成片数量上限：用户“最多 N” > 明确数量 > 默认上限。 */
  maxCount: number;
};

export const defaultMultipleOutputLimit = 5;

/**
 * 解析用户对多方案/多版本的最新授权与数量。
 * ACT: 仅说“给我三个方案/备选方案”不等于授权做三部成片；必须在同一/后续分句明确全部制作。
 * ACT: 越靠后的明确数量（如“改成两个版本”）覆盖更早数量；否定/只做一个/先给方案不制作会重置旧授权。
 */
export function resolveMultipleOutputRequirement(text: string): MultipleOutputRequirement {
  const clauses = text.split(/[。！？!?；;\n，,]+/).map(item => item.trim()).filter(Boolean);
  let wantsMultiplePlans = false;
  let authorizesAllProduction = false;
  let explicitCount: number | undefined;
  let explicitMax: number | undefined;
  for (const clause of clauses) {
    if (multiOutputNegation.test(clause) || noAllProduction.test(clause) || singleOutputOnly.test(clause) || plansOnly.test(clause)) {
      wantsMultiplePlans = false;
      authorizesAllProduction = false;
      explicitCount = undefined;
      explicitMax = undefined;
      continue;
    }
    const maxMatch = /(?:最多|至多|不超过|上限)\s*(?:做|制作|生成|出|给)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:个|种|套|版|支|份)?/.exec(clause);
    if (maxMatch) {
      const value = parseRequirementCount(maxMatch[1]);
      if (value !== undefined && value >= 2) explicitMax = value;
    }
    if (multiOutputPositive.test(clause)) {
      wantsMultiplePlans = true;
      const count = requestedOutputCount(clause);
      if (count !== undefined) explicitCount = count;
    }
    if (multiProductionAuthorized.test(clause)) authorizesAllProduction = true;
  }
  const authorized = wantsMultiplePlans && authorizesAllProduction;
  return {
    authorized,
    ...(explicitCount !== undefined ? { requestedCount: explicitCount } : {}),
    maxCount: explicitMax ?? explicitCount ?? defaultMultipleOutputLimit,
  };
}

/**
 * 用户是否明确要求多个备选方案/版本，并授权全部真实制作；没有明确授权时不得自动扩大成片数量。
 */
export function requirementRequestsMultipleOutputs(text: string) {
  return resolveMultipleOutputRequirement(text).authorized;
}

/** 用户明确要求的方案/成片数量；未明确数量时返回 undefined（调用方用 maxCount 约束上限）。 */
export function requirementRequestedOutputCount(text: string): number | undefined {
  return resolveMultipleOutputRequirement(text).requestedCount;
}

type RequirementCandidate = {
  index: number;
  text: string;
  modification: boolean;
  continuationOnly: boolean;
  /** 当前 prompt 不是用户原话时，历史中同文的委派/系统占位消息也不进入有效要求。 */
  ignored?: boolean;
  /** 该候选对应的会话消息 ID；由当前 prompt 临时补入的候选没有 ID。 */
  messageId?: string;
  at: number;
};

function collectCandidates(input: EffectiveRequirementInput) {
  const deletedIds = new Set<string>();
  for (const entry of input.history.getBranch()) {
    if (entry.type === "custom" && entry.customType === "easyvideogenDeletedUser") deletedIds.add(entry.id);
  }
  const candidates: RequirementCandidate[] = [];
  for (const entry of input.history.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "user" || deletedIds.has(entry.id)) continue;
    let record: ReturnType<typeof getAgentUserMessage>;
    try { record = getAgentUserMessage(input.history, entry.id); } catch { record = undefined; }
    const text = cleanText(record?.content ?? textOfContent(entry.message.content));
    // ACT: 服务端合成的恢复/自动续轮 prompt 落盘后仍是 user 角色消息，但不能被当作真实用户原话。
    if (!text || isServerSyntheticPrompt(text)) continue;
    candidates.push({
      index: candidates.length,
      text,
      modification: isRequirementModification(text),
      continuationOnly: isContinuationOnlyRequirement(text),
      messageId: entry.id,
      at: Date.parse(entry.timestamp) || 0,
    });
  }
  const current = cleanText(input.prompt);
  if (input.ignorePrompt && current) {
    const currentKey = comparable(current);
    for (const candidate of candidates) {
      if (comparable(candidate.text) === currentKey) candidate.ignored = true;
    }
  }
  // ACT: 服务端合成的恢复/自动续轮 prompt 不是用户原话，不能进入有效要求与验收依据。
  const syntheticPrompt = Boolean(current && isServerSyntheticPrompt(current));
  if (current && !syntheticPrompt && !input.ignorePrompt) {
    const currentKey = comparable(current);
    const recordedAnywhere = candidates.some(item => comparable(item.text) === currentKey);
    const lastUser = candidates.at(-1);
    // ACT: 历史里已有比本轮入口更新的真实用户消息（运行中引导/排队输入）时，初始 prompt 不能再次追加成最新；
    // 正常新输入（历史里尚无更晚消息）仍可覆盖较早的同文要求；重发分支已被截断到目标之前。
    const hasNewerHistoryUser = input.currentPromptAt !== undefined
      && candidates.some(candidate => candidate.at > input.currentPromptAt!);
    const shouldAdd = input.includeCurrentPrompt !== false
      ? !hasNewerHistoryUser && !(lastUser && comparable(lastUser.text) === currentKey)
      : !recordedAnywhere;
    if (shouldAdd) {
      candidates.push({
        index: candidates.length,
        text: current,
        modification: isRequirementModification(current),
        continuationOnly: isContinuationOnlyRequirement(current),
        at: Date.now(),
      });
    }
  }
  return candidates;
}

function renderRequirementOverrides(overrides: readonly RequirementObjectOverride[]) {
  if (!overrides.length) return "";
  // ACT: 当前有效要求完整保留对象覆盖结果，不按摘要预算截断仍有效的约束。
  const lines = overrides.map(override => {
    let line = `- ${override.object}：${override.current}`;
    if (override.deferred?.length) {
      line += `（禁止仍有效；后续「${override.deferred.join("；")}」未明确解除禁止，在解除前不生效、不构成覆盖）`;
    } else if (override.lifted) {
      line += `（已由「${override.lifted}」明确解除较早的禁止）`;
    }
    if (override.superseded.length) {
      line += `（较早的「${override.superseded.join("；")}」已被覆盖，仅留痕，不作为有效指令）`;
    }
    return line;
  });
  return [
    "【当前有效要求（按对象解析；仅本段为当前有效指令，较早冲突内容已失效）】",
    "说明：禁止/否定要求持续有效，直到用户明确解除（如“可以加字幕”）；后续普通描述不会使其失效。",
    ...lines,
  ].join("\n");
}

/**
 * 从会话用户原话整理唯一一份有效要求：原始目标 + 最新明确修改/撤销/禁止 + 最新实质要求。
 * ACT: 只读用户消息，不把模型自述、计划或工具结果当作已确认事实；预算/停止/授权/订单状态留给程序控制。
 */
export function buildEffectiveRequirement(input: EffectiveRequirementInput): EffectiveRequirement {
  const all = collectCandidates(input);
  const usable = all.filter(candidate => !candidate.ignored);
  if (!usable.length) {
    return {
      text: "（会话中没有可恢复的用户文字要求；以当前会话上下文、制作记录与实际工具状态为准，不补造用户要求。）",
      digest: "（会话中没有可恢复的用户文字要求；以当前会话上下文、制作记录与实际工具状态为准，不补造用户要求。）",
      sources: [],
      messageIds: [],
      totalMessages: all.length,
      includedMessages: 0,
    };
  }
  // 只有“继续/好的/重新生成”时保留原话作为唯一线索；存在实质要求时这些消息不参与选择，避免覆盖原目标。
  const substantive = usable.filter(item => !item.continuationOnly);
  const pool = substantive.length ? substantive : usable;
  const original = pool[0]!;
  const latest = pool[pool.length - 1]!;
  // 对象级覆盖：较早“使用参考图 A”被后续“弃用图 A，改用图 B”覆盖后，不能继续作为并列有效指令。
  const rawResolution = resolveRequirementOverrides(usable.map(item => item.text));
  const remapSourceIndex = <T,>(map: Map<number, T>): Map<number, T> => new Map(
    [...map.entries()].flatMap(([position, value]) => {
      const candidate = usable[position];
      return candidate ? [[candidate.index, value] as const] : [];
    }),
  );
  const resolution: RequirementOverrideResolution = {
    overrides: rawResolution.overrides,
    supersededSources: remapSourceIndex(rawResolution.supersededSources),
    supersededClauses: remapSourceIndex(rawResolution.supersededClauses),
    deferredClauses: remapSourceIndex(rawResolution.deferredClauses),
  };
  // ACT: 已被对象覆盖判定为失效或仍在禁止下挂起的子句，不能再被视频流程解析拿来放开策略或顺序。
  const inactiveClauses = new Map<number, Set<string>>();
  for (const source of [resolution.supersededClauses, resolution.deferredClauses]) {
    for (const [index, entries] of source) {
      const clauses = inactiveClauses.get(index) ?? new Set<string>();
      for (const entry of entries) for (const clause of videoWorkflowClauses(entry.clause)) clauses.add(clause);
      inactiveClauses.set(index, clauses);
    }
  }
  const workflowTexts = pool.map(candidate => {
    const inactive = inactiveClauses.get(candidate.index);
    return inactive?.size
      ? videoWorkflowClauses(candidate.text).filter(clause => !inactive.has(clause)).join("，")
      : candidate.text;
  });
  const videoWorkflow = resolveVideoWorkflowRequirement(workflowTexts, pool.map(candidate => candidate.at));
  if (videoWorkflow.framePolicy && videoWorkflow.framePolicyUpdatedAt !== undefined
    && input.videoSettingsUpdatedAt !== undefined && input.videoSettingsUpdatedAt >= videoWorkflow.framePolicyUpdatedAt) {
    delete videoWorkflow.framePolicy;
    delete videoWorkflow.framePolicyUpdatedAt;
  }
  const overrideBlock = renderRequirementOverrides(resolution.overrides);
  const baseHeader = [
    "【用户有效要求｜服务端按会话用户原话整理，不含模型推测】",
    "说明：原始目标保留；越靠后的明确修改/撤销/禁止优先于更早要求；“继续/好的/重新生成”不改变目标；已删除消息不恢复；预算、停止、授权和订单状态由服务端实时控制，本段不决定这些状态。",
  ].join("\n");
  const videoWorkflowBlock = renderVideoWorkflowRequirement(videoWorkflow);
  const header = [baseHeader, videoWorkflowBlock, overrideBlock].filter(Boolean).join("\n");
  // ACT: 有效要求正文完整保留每条实质用户原话（按时间顺序 + 对象覆盖注记），不做字数预算截断；
  // 仍有效的时长、数量、比例和禁止项不能因摘要或上下文预算被丢弃，需要减量时先省略不构成要求的继续/确认消息。
  const kindOf = (candidate: RequirementCandidate): "original" | "modification" | "latest" | "recent" => candidate.index === original.index
    ? "original"
    : candidate.modification
      ? "modification"
      : candidate.index === latest.index
        ? "latest"
        : "recent";
  const selected = new Map<number, { text: string; kind: "original" | "modification" | "latest" | "recent" }>();
  for (const candidate of pool) selected.set(candidate.index, { text: candidate.text, kind: kindOf(candidate) });
  const labels: Record<string, string> = {
    original: "原始目标", modification: "明确修改/撤销", latest: "最近要求", recent: "补充要求",
  };
  // ACT: 保持时间顺序；标题只标一次，各消息前标来源，使生成/恢复/验收看到同一份有效要求。
  const ordered = [...selected.entries()].sort(([left], [right]) => left - right);
  const sources = [...new Set(ordered.map(([, item]) => labels[item.kind]!))];
  const includedMessages = selected.size;
  const omitted = Math.max(0, usable.length - includedMessages);
  const body = [
    ...ordered.map(([index, item]) => {
      const base = `【${labels[item.kind]}】${item.text}`;
      // ACT: 只标注本条消息里真正被覆盖/暂不生效的具体子句；同一消息里仍有效的其它要求继续有效。
      const note = requirementOverrideNote(index, item.text, resolution);
      return note ? `${base}\n${note}` : base;
    }),
    ...(omitted > 0 ? [`（另有 ${omitted} 条仅表示继续/确认的用户消息未摘录；完整原文仍在会话历史）`] : []),
  ].join("\n\n");
  const text = `${header}\n\n${body}`;
  // 短摘要：保留全部仍有效的对象约束、修改/禁止与原始目标，不能只留一条最新修改或把禁止默默丢掉。
  const supersededKeys = new Set<string>();
  for (const list of [...resolution.supersededClauses.values(), ...resolution.deferredClauses.values()]) {
    for (const item of list) {
      const key = normalizeOverrideClause(item.clause);
      if (key) supersededKeys.add(key);
    }
  }
  const overrideRepresentedKeys: string[] = [];
  for (const override of resolution.overrides) {
    for (const text of [override.current, ...(override.deferred ?? []), ...(override.lifted ? [override.lifted] : []), ...override.superseded]) {
      const key = normalizeOverrideClause(text);
      if (key) overrideRepresentedKeys.push(key);
    }
  }
  type DigestCandidate = { order: number; priority: number; line: string };
  const digestCandidates: DigestCandidate[] = [];
  let digestOrder = 0;
  for (const override of resolution.overrides) {
    const current = override.current.length > 140 ? `${override.current.slice(0, 139)}…` : override.current;
    let line = `- ${override.object}：${current}`;
    if (override.deferred?.length) {
      const deferred = override.deferred.join("；");
      line += `（禁止仍有效；后续「${deferred.length > 120 ? `${deferred.slice(0, 119)}…` : deferred}」未解除禁止，暂不生效）`;
    }
    if (override.lifted) line += `（已由「${override.lifted}」明确解除较早禁止）`;
    if (line.length > 300) line = `${line.slice(0, 299)}…`;
    const activeProhibition = clauseProhibitsObject(override.current, override.object) || Boolean(override.deferred?.length);
    digestCandidates.push({ order: digestOrder++, priority: activeProhibition ? 0 : 1, line });
  }
  const effectiveMods: string[] = [];
  const seenMods = new Set<string>();
  for (const candidate of usable) {
    if (candidate.continuationOnly) continue;
    for (const piece of candidate.text.split(/[，,。！？!?；;\n]+/).map(item => item.trim()).filter(Boolean)) {
      if (!isRequirementModification(piece)) continue;
      const key = normalizeOverrideClause(piece);
      if (!key || key.length < 2 || seenMods.has(key)) continue;
      if ([...supersededKeys].some(blocked => blocked.includes(key) || key.includes(blocked))) continue;
      if (overrideRepresentedKeys.some(represented => represented.includes(key) || key.includes(represented))) continue;
      seenMods.add(key);
      effectiveMods.push(piece);
    }
  }
  const prohibitionLike = (value: string) => /(?:禁止|严禁|不要|不能|不得|不准|不许|不许|别|无需|不需要|不用|不添加|不加|不出现|去掉|去除|删除|删掉|移除|取消|禁用|关闭|关掉|放弃|弃用|没有|无)/.test(value);
  for (const piece of effectiveMods) {
    const snippet = compactModification(piece, 100).text;
    digestCandidates.push({
      order: digestOrder++,
      priority: prohibitionLike(piece) ? 0 : 1,
      line: `- ${prohibitionLike(piece) ? "禁止/修改" : "修改"}：${snippet}`,
    });
  }
  const continuationLed = /^\s*(?:第\s*[一二三四五六七八九十\d]+\s*[轮条步][：:]\s*)?(?:继续制作|继续(?:吧|完成)?|好的?|可以|确认|按这个来|开始制作)[。.!！,，、;；:：\s]/.test(latest.text);
  if (latest.index !== original.index && !latest.continuationOnly && !continuationLed) {
    const normalizedLatest = normalizeOverrideClause(latest.text);
    const represented = normalizedLatest && (overrideRepresentedKeys.some(key => key === normalizedLatest || key.includes(normalizedLatest)) || seenMods.has(normalizedLatest));
    if (!represented) {
      digestCandidates.push({
        order: digestOrder++,
        priority: 2,
        line: `- 最近要求：${truncateRequirement(latest.text, 200).text}`,
      });
    }
  }
  digestCandidates.push({
    order: digestOrder++,
    priority: 3,
    line: `- 原始目标（仅背景；其中已被后续要求覆盖的部分以本段当前有效要求为准）：${truncateRequirement(ordered[0]?.[1]?.text ?? original.text, 200).text}`,
  });
  const digestLines: string[] = [];
  let digestUsed = 0;
  const digestBudget = 3800;
  let digestOmitted = 0;
  // ACT: 预算不足时优先保留禁止项与“最新”修改（同类内新→旧），不能只保留较早修改而丢掉最新要求；
  // 被省略的较早要求在末尾明确计数提示，完整原文仍在会话历史。
  for (const candidate of [...digestCandidates].sort((left, right) => left.priority - right.priority || right.order - left.order)) {
    if (digestUsed + candidate.line.length + 1 > digestBudget) { digestOmitted += 1; continue; }
    digestLines.push(candidate.line);
    digestUsed += candidate.line.length + 1;
  }
  if (digestOmitted > 0) {
    digestLines.push(`- （另有 ${digestOmitted} 条较早要求因摘要预算省略；完整原文仍在会话历史，当前有效要求优先以上列最新项为准）`);
  }
  const digest = [
    "【当前有效要求摘要｜仅供展示；执行、交付判断与评审以完整有效要求为准，禁止/否定要求持续有效（除非用户明确解除），已被后续修改/撤销覆盖的旧要求不作为有效指令】",
    ...digestLines,
  ].join("\n");
  return {
    text,
    digest,
    sources,
    messageIds: [...new Set([...selected.keys()].map(index => all[index]?.messageId).filter((id): id is string => Boolean(id)))],
    totalMessages: all.length,
    includedMessages,
    ...(Object.keys(videoWorkflow).length ? { videoWorkflow } : {}),
    ...(resolution.overrides.length ? { objectOverrides: resolution.overrides } : {}),
  };
}

/** 有效要求的稳定身份：绑定完整要求正文与实际来源消息；尾部要求变化或来源变化都会改变 hash。 */
export function effectiveRequirementHash(requirement: Pick<EffectiveRequirement, "text" | "messageIds">) {
  return createHash("sha256").update(JSON.stringify({ text: requirement.text, messageIds: requirement.messageIds })).digest("hex");
}

/** 旧口径只对完整 text 求 sha256；仅用于接受旧评审记录，避免未改要求的旧成片无谓重导重评。 */
export function legacyRequirementHash(requirement: Pick<EffectiveRequirement, "text">) {
  return createHash("sha256").update(requirement.text).digest("hex");
}

/**
 * 委派子 Agent 读取父/根会话的统一有效要求：从会话文件读取真实用户原话，不把子任务文本当用户要求。
 * 只接受会话文件名（basename）；越界路径/工作区兜底键直接返回 undefined。
 */
export function buildParentEffectiveRequirement(cwd: string, sessionFile: string | undefined, options: { videoSettingsUpdatedAt?: number } = {}) {
  if (!sessionFile || sessionFile.startsWith("workspace:") || /[\\/]/.test(sessionFile)) return undefined;
  try {
    const sessionPath = resolve(cwd, ".agent/sessions", sessionFile);
    const history = SessionManager.open(sessionPath, dirname(sessionPath), cwd);
    const requirement = buildEffectiveRequirement({
      prompt: "", history, includeCurrentPrompt: false,
      ...(options.videoSettingsUpdatedAt !== undefined ? { videoSettingsUpdatedAt: options.videoSettingsUpdatedAt } : {}),
    });
    return requirement.totalMessages ? requirement : undefined;
  } catch {
    return undefined;
  }
}
