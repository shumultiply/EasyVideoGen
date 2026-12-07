import { z } from "zod";
import { imagePlanSchema, shotIrSchema } from "@easyvideogen/node-shared/shot";

export type { MediaModel, MediaReference, MediaGenerationRequest, GeneratedMedia, MediaContext, MediaBatchResult, MediaBatchItemResult } from "@easyvideogen/tools-scaffold/runtime";

const relativePath = z.string().min(1).max(2048).refine(
  path => !/^[\\/]|[:\u0000-\u001f]/.test(path) && path.split(/[\\/]/).every(part => part && part !== "." && part !== ".."),
  "路径必须是工作区内的相对路径，不能包含空路径段或 ..",
);
const imageReference = z.strictObject({ path: relativePath, mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/i) });
const videoReference = z.strictObject({ path: relativePath, mimeType: z.string().regex(/^video\/[a-z0-9.+-]+$/i) });
const audioReference = z.strictObject({ path: relativePath, mimeType: z.string().regex(/^audio\/[a-z0-9.+-]+$/i) });
const sharedFields = {
  shotId: z.string().trim().min(1).max(128).optional().describe("来自 storyboardUpsert 的稳定镜头 ID；同镜重生成时复用"),
  title: z.string().trim().min(1).max(200).optional().describe("写入画布节点的显示名，优先使用分镜标题或镜头名；不传给供应商，不改变生成身份"),
  shotNumber: z.number().int().positive().max(9999).optional().describe("镜头号；没有标题时用于生成「分镜 N」显示名"),
  providerId: z.string().regex(/^[a-z][a-zA-Z0-9]{0,95}$/).optional(),
  modelId: z.string().trim().min(1).max(256).optional(),
  prompt: z.string().trim().min(1).max(100000),
  other: z.record(z.string(), z.json()).optional(),
  outputDirectory: relativePath.optional(),
  force: z.boolean().optional().describe("用户明确要求重新生成/再出一版时传 true：绕过已成功结果缓存，但仍重新估算并经过预算确认门；不得用于效果不满意时自动重做"),
  images: z.array(imageReference).max(64).optional(),
  ratio: z.string().regex(/^[1-9]\d{0,3}:[1-9]\d{0,3}$/).optional(),
};
// ACT: 图片与视频的 prompt 分开写工艺要求，schema 的 describe 是模型每次必读的文档；音频沿用裸字段。
const imagePrompt = z.string().trim().min(1).max(100000).describe("图片创作补充：imagePlan 已承载主体、站位、手部、道具、接触、光向和产品参考，这里只写没有进入合同的补充信息；不要重复 imagePlan 已有内容。品牌产品不得在这里虚构机型、参数、功能或外观；必须在 imagePlan.product 声明参考或用户已接受的通用外观。需要引用素材时仍可写 {{ref N}}。");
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
  purpose: imagePurposeSchema.default("shotKeyframe").describe("交付用途：asset=通用资产/普通人物图；characterMaster=首次角色母版，允许无参考；shotKeyframe=已有角色的剧情关键帧，强制 active 角色锚点。缺省按旧调用语义视为 shotKeyframe。"),
  // ACT: 基础 schema 供节点 HTTP 复用，旧式节点请求不带 imagePlan，不能在这里强制；Agent 专用 schema 才要求合同。
  imagePlan: imagePlanSchema.describe("静态画面客观合同（ImagePlan）；节点 HTTP/手动路径可选，shotKeyframe 必须提供或由 shotPlan 从 t=0 拍派生。").optional(),
  size: z.string().trim().min(1).max(64).optional(),
});
export const videoGenerationSchema = z.strictObject({
  ...sharedFields,
  prompt: videoPrompt,
  purpose: videoPurposeSchema.default("narrativeShot").describe("交付用途：asset=通用视频，只校验模型能力/参数/引用；narrativeShot=ShotIR 剧情内容合同；productShot=ShotIR 产品合同，不要求剧情冲突或人物对白。缺省按旧调用语义视为 narrativeShot。"),
  // ACT: 基础 schema 供节点 HTTP 复用，旧式节点请求不带 shotPlan；Agent 专用 schema 才按 purpose 要求计划。
  shotPlan: shotIrSchema.describe("结构化镜头计划（ShotIR）；提交入口会用同一份 Zod schema 与物理校验重新校验，narrativeShot/productShot 必填。").optional(),
  // ACT: 流水线模式下指向已连好文本入边的生成节点；与本次签名一致的同源 A9 正文优先作为最终 Prompt。
  targetNodeId: z.string().trim().min(1).max(256).optional(),
  referenceOrder: z.array(z.union([
    z.strictObject({ type: z.enum(["image", "video", "audio"]), index: z.number().int().min(0).max(63), subjectId: z.string().trim().min(1).max(128).optional().describe("图片引用对应的稳定角色 subjectId；只有角色 reference_image 槽位可以生成 <Subject N>，场景/产品/首尾帧/视频/音频不得占用角色槽位") }),
    z.strictObject({ type: z.enum(["firstFrame", "lastFrame", "text"]) }),
  ])).max(256).optional().describe("提示词引用标记与素材的对应关系，是否支持及具体转换方式由供应商适配器决定。referenceOrder[0] 对应 {{ref 1}}；image/video/audio 的 index:0 指对应媒体数组的第1项；firstFrame/lastFrame 指对应首尾帧；text 指 prompt 中已包含的同号参考 N 文本。"),
  videos: z.array(videoReference).max(64).optional(),
  audios: z.array(audioReference).max(64).optional(),
  firstFrame: imageReference.optional(),
  lastFrame: imageReference.optional(),
  resolution: z.string().trim().min(1).max(64).optional(),
  duration: z.number().finite().positive().max(3600).optional(),
  generateAudio: z.boolean().optional(),
  negativePrompt: z.string().trim().max(2000).optional().describe("独立负面提示词；只有目标模型 adapter 明确支持时才提交，不得写进普通 Prompt 冒充支持"),
  mode: videoMode.optional(),
  // ACT: 保留旧字段兼容；低置信提示只提示，不再因为模型自填 true 而绕过预检。
  acceptCameraWarnings: z.boolean().optional().describe("兼容旧调用保留；低置信镜头提示只作提示，高置信冲突始终阻断，本字段不再改变门禁"),
  upstreamText: z.enum(["auto", "always", "never"]).default("auto")
    .describe("上游正文策略。auto=存在与本次 shotPlanHash、mode/providerId/modelId、首帧条件、adapter 和角色图片槽位完全一致的同源正文时使用，否则由 ShotIR 编译；多个可读文本节点无法确定来源时报错。always=必须带 targetNodeId 且存在同源正文，否则返回 UPSTREAM_PROMPT_STALE。never=不读取，直接由 ShotIR 编译；只用于明确不走 A9 流水线的请求。最终 Prompt 会在生成确认卡中完整展示；ContextIR 若已执行可能已单独计费，视频生成只有最终确认后才计费。"),
});
// ACT: Agent 工具与节点 HTTP 共用字段定义，但 Agent 按 purpose 要求合同；缺省 purpose 保持旧调用必须提交合同的语义。
export const agentImageGenerationSchema = imageGenerationSchema.extend({
  // ACT: 完整合同/A9 已承载创作信息时不再强迫模型编造“无/继续”之类的补充。
  prompt: z.string().trim().max(100000).default("").describe("图片创作补充；shotKeyframe 的合同已完整时可以为空。只写未进入 ImagePlan 的新补充，不要重复合同；asset/characterMaster 的 prompt 就是正文。"),
  imagePlan: imagePlanSchema.optional().describe("静态画面客观合同（ImagePlan）；与 shotPlan 二选一。关键帧应尽量从视频 ShotIR 的 t=0 拍派生，不要另写一套状态。"),
  shotPlan: shotIrSchema.optional().describe("视频 ShotIR；未提供 imagePlan 时，从这条镜头的 t=0 拍派生图片合同，保证首帧与视频初始状态同源。"),
}).superRefine((value, ctx) => {
  if (value.purpose !== "shotKeyframe") return;
  if ((value.imagePlan === undefined) === (value.shotPlan === undefined)) {
    ctx.addIssue({ code: "custom", message: "shotKeyframe 需要 imagePlan 与 shotPlan 二选一；asset/characterMaster 不要求合同" });
  }
});
export const agentVideoGenerationSchema = videoGenerationSchema.extend({
  // ACT: asset 的 prompt 是正文；剧情/产品镜头有完整同源 A9 或 ShotIR 时，prompt 只是可选补充。
  prompt: z.string().trim().max(100000).default("").describe("视频创作补充。asset 时就是视频正文；同源 A9 正文或完整 ShotIR 已承载创作信息时可以为空，只写未进入正文的补充。"),
  shotPlan: shotIrSchema.optional().describe("结构化镜头计划（ShotIR）；narrativeShot/productShot 必填，提交入口会用同一份 Zod schema 与物理校验重新校验。"),
}).superRefine((value, ctx) => {
  if (value.purpose === "asset") return;
  if (value.shotPlan === undefined) {
    ctx.addIssue({ code: "custom", message: `${value.purpose} 视频必须提交 shotPlan；通用 asset 不需要` });
  }
});
