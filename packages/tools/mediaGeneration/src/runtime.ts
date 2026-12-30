import { z } from "zod";
import { imagePlanSchema, shotIrSchema, validateImagePlan, validateShotIr } from "@easyvideogen/node-shared/shot";
import { videoFramePlanSchema } from "@easyvideogen/node-shared/videoSettings";

export type { MediaModel, MediaReference, MediaGenerationRequest, GeneratedMedia, MediaContext, MediaBatchResult, MediaBatchItemResult } from "@easyvideogen/tools-scaffold/runtime";

const relativePath = z.string().min(1).max(2048).refine(
  path => !/^[\\/]|[:\u0000-\u001f]/.test(path) && path.split(/[\\/]/).every(part => part && part !== "." && part !== ".."),
  "路径必须是工作区内的相对路径，不能包含空路径段或 ..",
);
const imageReference = z.strictObject({ path: relativePath, mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/i, "图片 MIME 必须形如 image/png 或 image/jpeg") });
const videoReference = z.strictObject({ path: relativePath, mimeType: z.string().regex(/^video\/[a-z0-9.+-]+$/i, "视频 MIME 必须形如 video/mp4") });
const audioReference = z.strictObject({ path: relativePath, mimeType: z.string().regex(/^audio\/[a-z0-9.+-]+$/i, "音频 MIME 必须形如 audio/mpeg 或 audio/wav") });
const sharedFields = {
  shotId: z.string().trim().min(1).max(128).optional().describe("来自 storyboardUpsert 的稳定镜头 ID；同镜重生成时复用，并默认写回该镜头唯一已有的生成节点"),
  newNode: z.boolean().optional().describe("显式新建生成节点：同一 shotId 已对应生成节点时也另建一个新节点并保留旧节点；缺省时同一 shotId 唯一命中的已有生成节点会被默认写回并追加 active 版本（旧版本保留），只在用户明确要求新增独立节点或候选时传 true"),
  targetNodeId: z.string().trim().min(1).max(256).optional().describe("结果写回的原生成节点 ID；只传 videoGenerationNode / imageGenerationNode 等生成节点的 ID，不要传分镜/脚本文本节点或其他节点类型（错类型会被拒绝并提示实际类型）；显式目标必须存在且类型匹配，并与 newNode 互斥；已知所属镜头但不确定节点时可省略，由服务端按 shotId 唯一匹配生成节点。只传内部节点 ID，不发给供应商。"),
  title: z.string().trim().min(1).max(200).optional().describe("写入画布节点的显示名，优先使用分镜标题或镜头名；不传给供应商，不改变生成身份"),
  shotNumber: z.number().int().positive().max(9999).optional().describe("镜头号；没有标题时用于生成「分镜 N」显示名"),
  providerId: z.string().regex(/^[a-z][a-zA-Z0-9]{0,95}$/, "providerId 必须以小写字母开头，只能包含字母和数字").optional().describe("模型供应方 ID；与 modelId 必须同时指定，省略时按偏好与能力匹配"),
  modelId: z.string().trim().min(1).max(256).optional().describe("模型 ID；与 providerId 必须同时指定，省略时按偏好与能力匹配"),
  prompt: z.string().trim().min(1).max(100000),
  assetId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, "assetId 必须以字母或数字开头，只能包含字母、数字、点、下划线、冒号和连字符，最长 128 位").optional().describe("无 shotId/targetNodeId 的普通素材/关键帧的稳定内部身份；重生成沿用同一 id，不得用 Prompt 哈希或文件路径充当身份"),
  characterId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, "characterId 必须以字母或数字开头，只能包含字母、数字、点、下划线、冒号和连字符，最长 128 位").optional().describe("purpose=characterMaster 时必填的稳定角色 id；与 view 共同确定角色母版槽位"),
  view: z.enum(["front", "side", "back"]).optional().describe("purpose=characterMaster 时的角色母版视图；缺省为 front。角色母版只生成单人正面图，不要使用 side 或 back"),
  other: z.record(z.string(), z.json()).optional(),
  outputDirectory: relativePath.optional(),
  force: z.boolean().optional().describe("用户明确要求重新生成/再出一版时传 true：绕过已成功结果缓存，但仍重新估算并经过预算确认门；不得用于效果不满意时自动重做"),
  images: z.array(imageReference).max(64).optional().describe("本次实际提交的参考图/角色锚点；模型不支持参考图时必须说明能力冲突，并由用户选择支持参考的模型或显式确认放弃参考；不得自动删除用户参考图或降级为纯文本"),
  referenceOrder: z.array(z.strictObject({
    type: z.literal("image"),
    index: z.number().int().min(0).max(63),
    subjectId: z.string().trim().min(1).max(128).optional().describe("图片引用对应的稳定角色 subjectId；普通场景、产品参考不得占用人物身份槽位"),
  })).max(256).optional().describe("图片引用顺序与角色身份映射；与 images 的实际下标一一对应，不重排图片数组。普通参考图即使模型不支持 {{ref N}} 也可以使用。"),
  ratio: z.string().regex(/^[1-9]\d{0,3}:[1-9]\d{0,3}$/, "比例必须是「宽:高」的正整数比，如 16:9、9:16（每边 1–9999）").optional(),
};
// ACT: 图片与视频的 prompt 分开写工艺要求，schema 的 describe 是模型每次必读的文档；音频沿用裸字段。
const imagePrompt = z.string().trim().min(1).max(100000).describe("图片创作补充：imagePlan 已承载主体、站位、手部、道具、接触、光向和产品参考，这里只写没有进入合同的补充信息；不要重复 imagePlan 已有内容。品牌产品不得在这里虚构机型、参数、功能或外观；必须在 imagePlan.product 声明参考或用户已接受的通用外观。图片参考素材请用 images 数组与文字说明顺序，不支持 {{ref N}} 标记。");
const videoPrompt = z.string().trim().min(1).max(100000).describe("视频创作补充：带 targetNodeId 时，上游文本节点里由 ShotIR 编译、sourceVersion/shotPlanHash/promptHash 与本次 mode、模型、首帧条件、adapter、角色图片槽位校验一致的同源 A9 正文就是最终 Prompt，本字段只写未进入该正文的补充；没有同源正文时由 shotPlan 编译正文，本字段同样只作补充。不要重复两处已有内容。最终 Prompt 会在生成确认卡中完整展示；供应商启用 ContextIR 时，ContextIR 会先单独确认并按 token 单独计费，取消视频生成不退还这笔费用，视频生成只有最终确认后才计费。需要引用素材时仍可写 {{ref N}}，并在 referenceOrder 对应；不支持参考标记的 adapter 不会注入该标记。");
const referenceMode = z.templateLiteral([z.enum(["image", "video", "audio"]), "Reference:", z.number()])
  .refine(value => /Reference:(?:[1-9]\d?|1\d{2}|2[0-4]\d|25[0-6])$/.test(value), "参考数量必须在 1 到 256 之间");
const referenceModes = z.array(referenceMode).min(1).max(3);
const modeEnum = z.enum(["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional", "text"]);
const modeValue = z.union([modeEnum, referenceModes]);
// ACT: 交付用途决定走哪套内容合同；缺省保持旧调用语义（图片=关键帧、视频=剧情镜头），新流程显式传值。
export const imagePurposeSchema = z.enum(["asset", "characterMaster", "shotKeyframe"]);
export const videoPurposeSchema = z.enum(["asset", "narrativeShot", "productShot"]);
// ACT: 画布节点把 mode 存成 JSON 字符串（data.mode，枚举与数组都 stringify），Agent 读取画布文件
// 或节点配置后会原样回传；这里把合法的 JSON 字符串还原成枚举或数组，解析结果对所有调用方保持同一种形状。
const jsonModeValue = z.string().trim().min(1).max(4096).transform((value, ctx) => {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { parsed = undefined; }
  const mode = parsed === undefined ? undefined : modeValue.safeParse(parsed);
  if (mode?.success) return mode.data;
  ctx.addIssue({ code: "custom", message: "mode 需为模式名、引用模式数组，或两者的 JSON 字符串形式" });
  return z.NEVER;
});
const videoMode = z.union([modeValue, jsonModeValue]);

export const listMediaModelsSchema = z.strictObject({});
export const imageGenerationSchema = z.strictObject({
  ...sharedFields,
  prompt: imagePrompt,
  purpose: imagePurposeSchema.default("shotKeyframe").describe("交付用途：asset=通用资产/普通人物图；characterMaster=首次角色母版，只生成单人正面图，允许无参考；shotKeyframe=已有角色的剧情关键帧，强制已采用的正面角色锚点，同一角色只传一张正面图，并且必须提供 imagePlan 或 shotPlan 二选一。缺省按旧调用语义视为 shotKeyframe。"),
  // ACT: 基础 schema 供节点 HTTP 复用，旧式节点请求不带 imagePlan，不能在这里强制；Agent 专用 schema 才要求合同。
  imagePlan: imagePlanSchema.describe("静态画面客观合同（ImagePlan）；节点 HTTP/手动路径可选，shotKeyframe 必须提供或由 shotPlan 从 t=0 拍派生。").optional(),
  size: z.string().trim().min(1).max(64).optional(),
});
export const videoGenerationSchema = z.strictObject({
  ...sharedFields,
  prompt: videoPrompt,
  purpose: videoPurposeSchema.default("narrativeShot").describe("交付用途：asset=通用视频，只校验模型能力/参数/引用；narrativeShot=ShotIR 剧情内容合同；productShot=ShotIR 产品合同，不要求剧情冲突或人物对白；narrativeShot/productShot 必须提供 shotPlan，或提供由同一镜头 ShotIR 生成的首帧供服务端复用计划。缺省按旧调用语义视为 narrativeShot。"),
  // ACT: 基础 schema 供节点 HTTP 复用，旧式节点请求不带 shotPlan；Agent 专用 schema 才按 purpose 要求计划。
  shotPlan: shotIrSchema.describe("结构化镜头计划（ShotIR）；提交入口会用同一份 Zod schema 与物理校验重新校验，narrativeShot/productShot 必填。").optional(),
  // ACT: 流水线模式下指向已连好文本入边的生成节点；与本次签名一致的同源 A9 正文优先作为最终 Prompt。
  referenceOrder: z.array(z.union([
    z.strictObject({ type: z.enum(["image", "video", "audio"]), index: z.number().int().min(0).max(63), subjectId: z.string().trim().min(1).max(128).optional().describe("图片引用对应的稳定角色 subjectId；只有角色 reference_image 槽位可以生成 <Subject N>，场景/产品/首尾帧/视频/音频不得占用角色槽位") }),
    z.strictObject({ type: z.enum(["firstFrame", "lastFrame", "text"]) }),
  ])).max(256).optional().describe("提示词引用标记与素材的对应关系，是否支持及具体转换方式由供应商适配器决定。referenceOrder[0] 对应 {{ref 1}}；image/video/audio 的 index:0 指对应媒体数组的第1项；firstFrame/lastFrame 指对应首尾帧；text 指 prompt 中已包含的同号参考 N 文本。"),
  videos: z.array(videoReference).max(64).optional(),
  audios: z.array(audioReference).max(64).optional(),
  firstFrame: imageReference.optional().describe("首帧图片（画布图片节点的当前输出路径）。framePlan.strategy=first/firstLast 时必须有首帧：显式传入，或传 targetNodeId 且该节点已用 node:setFirstFrame 绑定首帧、本次不传 images，由服务端读取节点绑定的帧"),
  lastFrame: imageReference.optional().describe("尾帧图片；framePlan.strategy=firstLast 时必须提供，或由 targetNodeId 节点已绑定的第二张帧图片读取"),
  framePlan: videoFramePlanSchema.optional().describe("本片段首尾帧方案：strategy=none/first/firstLast；reason 写实际起止构图和衔接依据；source=auto 表示 AI 规划，manual 仅用于用户已手动选择的节点。newImageCount 是本方案新增图片数量，已有合适素材优先复用。continuationFromShotId 仅在本段按分镜紧邻上一段连续已采用视频、取其真实最后一帧作为首帧时填写上一段 shotId。必须与目标节点保存的方案及实际 mode、首尾帧一致。"),
  resolution: z.string().trim().min(1).max(64).optional(),
  duration: z.number().finite().positive().max(3600).optional(),
  generateAudio: z.boolean().optional(),
  negativePrompt: z.string().trim().max(2000).optional().describe("独立负面提示词；只有目标模型 adapter 明确支持时才提交，不得写进普通 Prompt 冒充支持"),
  mode: videoMode.optional().describe("生成模式；省略且传 targetNodeId 时继承目标节点当前模式。仅首帧用 singleImage（或模型支持的 endFrameOptional），首尾帧用 startEndRequired/endFrameOptional/startFrameOptional；多图参考模式下图片只作参考，不算首帧"),
  // ACT: 保留旧字段兼容；低置信提示只提示，不再因为模型自填 true 而绕过预检。
  acceptCameraWarnings: z.boolean().optional().describe("兼容旧调用保留；低置信镜头提示只作提示，高置信冲突始终阻断，本字段不再改变门禁"),
  upstreamText: z.enum(["auto", "always", "never"]).default("auto")
    .describe("上游正文策略。auto=存在与本次 shotPlanHash、mode/providerId/modelId、首帧条件、adapter 和角色图片槽位完全一致的同源正文时使用，否则由 ShotIR 编译；多个可读文本节点无法确定来源时报错。always=必须带 targetNodeId 且存在同源正文，否则返回 UPSTREAM_PROMPT_STALE。never=不读取，直接由 ShotIR 编译；只用于明确不走 A9 流水线的请求。最终 Prompt 会在生成确认卡中完整展示；ContextIR 若已执行可能已单独计费，视频生成只有最终确认后才计费。"),
});
// ACT: Agent 工具与节点 HTTP 共用字段定义，但 Agent 按 purpose 要求合同；缺省 purpose 保持旧调用必须提交合同的语义。
const agentImageGenerationFields = imageGenerationSchema.extend({
  // ACT: 完整合同/A9 已承载创作信息时不再强迫模型编造“无/继续”之类的补充。
  prompt: z.string().trim().max(100000).default("").describe("图片创作补充；shotKeyframe 的合同已完整时可以为空，asset/characterMaster 必须提供非空正文。只写未进入 ImagePlan 的新补充，不要重复合同；asset/characterMaster 的 prompt 就是正文。"),
  imagePlan: imagePlanSchema.optional().describe("静态画面客观合同（ImagePlan）；shotKeyframe 与 shotPlan 二选一（必须提供其中一个）。关键帧应尽量从视频 ShotIR 的 t=0 拍派生，不要另写一套状态。"),
  shotPlan: shotIrSchema.optional().describe("视频 ShotIR；shotKeyframe 与 imagePlan 二选一（必须提供其中一个），未提供 imagePlan 时从这条镜头的 t=0 拍派生图片合同，保证首帧与视频初始状态同源。"),
});
const agentVideoGenerationFields = videoGenerationSchema.extend({
  // ACT: asset 的 prompt 是正文；剧情/产品镜头有完整同源 A9 或 ShotIR 时，prompt 只是可选补充。
  prompt: z.string().trim().max(100000).default("").describe("视频创作补充。asset 时就是视频正文，必须非空；同源 A9 正文或完整 ShotIR 已承载创作信息时可以为空，只写未进入正文的补充。"),
  shotPlan: shotIrSchema.optional().describe("结构化镜头计划（ShotIR）；narrativeShot/productShot 必须提供，或首帧由同一镜头 ShotIR 生成时省略并由服务端直接复用那份计划。提交入口会用同一份 Zod schema 与物理校验重新校验。"),
});

type AgentGenerationIssue = { path: (string | number)[]; message: string };

/**
 * ACT: 跨字段约束独立于字段 schema 计算，字段级错误（如焦段/枚举的无效联合）中止 Zod 校验时也能一次列出，
 * 不让模型先修一个字段、再次调用才发现缺模型或缺少合同。
 */
function agentGenerationCrossFieldIssues(mediaType: "image" | "video", value: Record<string, unknown>): AgentGenerationIssue[] {
  const issues: AgentGenerationIssue[] = [];
  if (Boolean(value.providerId) !== Boolean(value.modelId)) {
    issues.push({ path: [value.providerId ? "modelId" : "providerId"], message: "providerId 与 modelId 必须同时指定" });
  }
  if (typeof value.targetNodeId === "string" && value.targetNodeId.trim() && value.newNode === true) {
    issues.push({ path: ["targetNodeId"], message: "targetNodeId 与 newNode: true 不能同时使用：写回已有节点只传 targetNodeId，新增独立节点请去掉 targetNodeId 并保留 newNode: true" });
  }
  const purpose = typeof value.purpose === "string" ? value.purpose : mediaType === "image" ? "shotKeyframe" : "narrativeShot";
  const prompt = typeof value.prompt === "string" ? value.prompt : value.prompt === undefined ? "" : undefined;
  if (mediaType === "image") {
    if (purpose === "characterMaster") {
      if (!(typeof value.characterId === "string" && value.characterId.trim())) issues.push({ path: ["characterId"], message: "purpose=characterMaster 必须提供稳定 characterId" });
      if (value.view !== undefined && value.view !== "front") issues.push({ path: ["view"], message: "purpose=characterMaster 只生成单人正面图，view 只能是 front 或省略" });
    }
    if (purpose !== "shotKeyframe" && prompt !== undefined && !prompt.trim()) {
      issues.push({ path: ["prompt"], message: "asset/characterMaster 图片需要非空 prompt；ImagePlan 只用于 shotKeyframe" });
    }
    if (purpose === "shotKeyframe" && (value.imagePlan === undefined) === (value.shotPlan === undefined)) {
      issues.push({ path: [], message: "shotKeyframe 需要 imagePlan 与 shotPlan 二选一；asset/characterMaster 不要求合同" });
    }
    return issues;
  }
  if (purpose === "asset") {
    if (prompt !== undefined && !prompt.trim()) issues.push({ path: ["prompt"], message: "purpose=asset 视频需要非空 prompt；ShotIR 不参与 asset 正文" });
    return issues;
  }
  // ACT: 首帧若由同一镜头 ShotIR 生成，服务端会复用首帧版本里保存的计划；此时允许省略 shotPlan，由提交入口核验可复用性。
  if (value.shotPlan === undefined && !(value.firstFrame as { path?: unknown } | undefined)?.path) {
    issues.push({ path: [], message: `${purpose} 视频必须提交 shotPlan，或提供由同一镜头 ShotIR 生成的首帧供服务端复用计划；通用 asset 不需要` });
  }
  return issues;
}

export const agentImageGenerationSchema = agentImageGenerationFields.superRefine((value, ctx) => {
  for (const issue of agentGenerationCrossFieldIssues("image", value as unknown as Record<string, unknown>)) {
    ctx.addIssue({ code: "custom", ...(issue.path.length ? { path: issue.path } : {}), message: issue.message });
  }
});
export const agentVideoGenerationSchema = agentVideoGenerationFields.superRefine((value, ctx) => {
  for (const issue of agentGenerationCrossFieldIssues("video", value as unknown as Record<string, unknown>)) {
    ctx.addIssue({ code: "custom", ...(issue.path.length ? { path: issue.path } : {}), message: issue.message });
  }
});

function issuePathFromString(path: string): (string | number)[] {
  return path.split(".").filter(Boolean).map(segment => /^\d+$/.test(segment) ? Number(segment) : segment);
}

/** 计划结构本身合法时，补上不依赖画布/模型/授权的物理与身份冲突；需要上下文的检查留给提交准备链。 */
function agentGenerationSemanticIssues(mediaType: "image" | "video", value: Record<string, unknown>): z.core.$ZodIssue[] {
  const issues: z.core.$ZodIssue[] = [];
  const purpose = typeof value.purpose === "string" ? value.purpose : mediaType === "image" ? "shotKeyframe" : "narrativeShot";
  const add = (prefix: string, path: string, message: string) => {
    issues.push({ code: "custom", path: [prefix, ...issuePathFromString(path)], message } as z.core.$ZodIssue);
  };
  if (mediaType === "image") {
    if (value.imagePlan !== undefined && imagePlanSchema.safeParse(value.imagePlan).success) {
      for (const issue of validateImagePlan(value.imagePlan).issues) if (issue.severity === "error") add("imagePlan", issue.path, issue.message);
    } else if (purpose === "shotKeyframe" && value.shotPlan !== undefined && shotIrSchema.safeParse(value.shotPlan).success) {
      for (const issue of validateShotIr(value.shotPlan).issues) if (issue.severity === "error") add("shotPlan", issue.path, issue.message);
    }
    return issues;
  }
  // ACT: 通用 asset 不读取 ShotIR，传了也不参与生成；不能把已忽略的计划当成参数错误拒绝。
  if (purpose !== "asset" && value.shotPlan !== undefined && shotIrSchema.safeParse(value.shotPlan).success) {
    for (const issue of validateShotIr(value.shotPlan).issues) if (issue.severity === "error") add("shotPlan", issue.path, issue.message);
  }
  return issues;
}

/** 先校验字段 schema，再独立补上跨字段约束与不依赖上下文的计划校验；字段级无效联合中止 Zod 校验时也返回本次可确定的全部问题。 */
export function agentGenerationArgumentIssues(mediaType: "image" | "video", args: unknown): z.core.$ZodIssue[] {
  const schema = mediaType === "image" ? agentImageGenerationFields : agentVideoGenerationFields;
  const parsed = schema.safeParse(args);
  const issues: z.core.$ZodIssue[] = parsed.success ? [] : [...parsed.error.issues];
  if (args && typeof args === "object" && !Array.isArray(args)) {
    for (const issue of agentGenerationCrossFieldIssues(mediaType, args as Record<string, unknown>)) {
      if (issues.some(existing => existing.code === "custom" && JSON.stringify(existing.path ?? []) === JSON.stringify(issue.path) && existing.message === issue.message)) continue;
      issues.push({ code: "custom", ...(issue.path.length ? { path: issue.path } : {}), message: issue.message } as z.core.$ZodIssue);
    }
    for (const issue of agentGenerationSemanticIssues(mediaType, args as Record<string, unknown>)) {
      if (issues.some(existing => existing.code === "custom" && JSON.stringify(existing.path ?? []) === JSON.stringify(issue.path ?? []) && existing.message === issue.message)) continue;
      issues.push(issue);
    }
  }
  return issues;
}
