import { z } from "zod";
import { cameraMoveValues, shotTypeValues } from "./shotCraft";

const nodeId = z.string().trim().min(1).max(256);
const referenceList = z.array(nodeId).max(32).default([]);

export const shotTypeSchema = z.enum(shotTypeValues);
export const cameraMoveSchema = z.enum(cameraMoveValues);

export const storyboardLightingSchema = z.strictObject({
  timeOfDay: z.enum(["黎明", "清晨", "上午", "正午", "下午", "黄昏", "夜晚", "深夜"]).describe("时段"),
  source: z.string().trim().min(1).max(200).describe("光源与光质，写具体：如「左侧窗户自然光，柔和散射」「头顶灯管冷白光，机器下方投硬阴影」"),
  tone: z.enum(["冷", "暖", "冷暖对比", "中性"]).describe("冷暖倾向；不要写开尔文色温数值"),
  colorAnchors: z.array(z.string().trim().min(1).max(40)).min(3).max(5).describe("3-5 个画面主色锚点，写具体色名或 Hex，锁定色彩基调"),
});

export const storyboardShotSchema = z.strictObject({
  nodeId: nodeId.optional().describe("更新已有分镜文本节点时传入该节点 ID；省略则新建节点"),
  shotId: z.string().trim().min(1).max(128).optional().describe("同一镜头重生成时复用的稳定 ID；省略时首次写入自动生成"),
  shotNumber: z.number().int().positive().max(9999).optional().describe("镜头号；省略时按数组顺序从 1 开始"),
  title: z.string().trim().min(1).max(200).optional().describe("镜头标题，写入节点显示名和正文"),
  sceneRef: nodeId.optional().describe("场景节点的画布 ID；工具会校验其真实存在"),
  characterRefs: referenceList.describe("角色节点的画布 ID 列表；工具会校验每个 ID 真实存在"),
  propRefs: referenceList.describe("道具节点的画布 ID 列表；工具会校验每个 ID 真实存在"),
  shotType: shotTypeSchema.describe("景别"),
  cameraMove: cameraMoveSchema.describe("运镜；每镜只选一种"),
  environment: z.string().trim().min(1).max(2000).describe("场景完整描述：地点+空间布局+环境细节。写具体名词清单（如「湿沥青、斑马线、霓虹灯倒映在水洼里」），不写「美丽的街道」这类概括词；写清关键陈设的相对位置（如「入口在画面左侧」「长桌在中景偏右，桌尾距后墙约两米」）"),
  lighting: storyboardLightingSchema.describe("光线设定：时段+光源+冷暖+主色锚点"),
  action: z.string().trim().min(1).max(2000).describe("主体动作：按先后节拍写可见动作（如「走四步到窗前，停顿，拉开窗帘」）；情绪必须转成可见动作或肢体语言（如「悲伤」写成「攥紧的拳头、移开的视线」），不写抽象情绪词"),
  spaceRelation: z.string().trim().max(1200).optional().describe("空间与位置关系：主体之间的画面左右、前后遮挡、相对距离，以及进出画方向；如「她站在画面左侧桌沿，他在她右后方约一米，被她的肩膀遮住半边脸；她从右向左走出画面」。人物、道具多于一个时必须写"),
  appearance: z.string().trim().max(1200).optional().describe("人物外观与装饰细节：服装材质与版型、配饰位置（如「左腕细银表带」「领口别一枚铜色胸针」）、发型、随身物；只写运动中仍可辨认的特征，不罗列与剧情无关的饰品"),
  microExpression: z.string().trim().max(800).optional().describe("微表情与视线：选 2-4 个可观察点（眉心、嘴角、呼吸、视线落点、手指），写清触发原因；如「听到门响后眉心收紧，视线移向画面右侧，手指停住」"),
  ambientMotion: z.string().trim().max(800).optional().describe("环境动态：至少一个主动元素（风、雾、蒸汽、水、人群、屏幕闪烁）证明空间是活的，并写明幅度小于主体动作；如「窗帘被风吹得鼓起一角，光柱里有悬浮灰尘」"),
  endingFrame: z.string().trim().max(800).optional().describe("落幅：本镜结束时主体在哪、手和道具归位到哪、镜头停在哪、画面最后看见什么；避免模型在段尾自行补戏"),
  dialogue: z.string().trim().max(4000).optional().describe("台词原文"),
  narration: z.string().trim().max(4000).optional().describe("旁白或画外音"),
  durationHint: z.number().finite().positive().max(3600).optional().describe("时长提示，单位秒；只写入文本，不控制生成参数"),
});

export const storyboardUpsertSchema = z.strictObject({
  shots: z.array(storyboardShotSchema).min(1).max(48).describe("按镜头顺序排列的分镜数组；每个元素写入一个文本节点"),
});

export type StoryboardShot = z.infer<typeof storyboardShotSchema>;
export type StoryboardUpsertRequest = z.infer<typeof storyboardUpsertSchema>;
export type StoryboardNodeInfo = { id: string; label: string; type: string; shotId?: string; materialCategory?: "scene" | "prop" };

export function storyboardPayload(shot: StoryboardShot, index: number) {
  return {
    schema: 1,
    ...(shot.shotId ? { shotId: shot.shotId } : {}),
    shotNumber: shot.shotNumber ?? index + 1,
    ...(shot.title ? { title: shot.title } : {}),
    ...(shot.sceneRef ? { sceneRef: shot.sceneRef } : {}),
    characterRefs: [...new Set(shot.characterRefs)],
    propRefs: [...new Set(shot.propRefs)],
    shotType: shot.shotType,
    cameraMove: shot.cameraMove,
    environment: shot.environment,
    lighting: shot.lighting,
    action: shot.action,
    ...(shot.spaceRelation ? { spaceRelation: shot.spaceRelation } : {}),
    ...(shot.appearance ? { appearance: shot.appearance } : {}),
    ...(shot.microExpression ? { microExpression: shot.microExpression } : {}),
    ...(shot.ambientMotion ? { ambientMotion: shot.ambientMotion } : {}),
    ...(shot.endingFrame ? { endingFrame: shot.endingFrame } : {}),
    ...(shot.dialogue ? { dialogue: shot.dialogue } : {}),
    ...(shot.narration ? { narration: shot.narration } : {}),
    ...(shot.durationHint !== undefined ? { durationHint: shot.durationHint } : {}),
  };
}

function referenceText(id: string, refs: ReadonlyMap<string, StoryboardNodeInfo>) {
  const node = refs.get(id);
  return node ? `${node.label}（${node.id}）` : id;
}

function durationText(value: number) {
  return Number.isInteger(value) ? `${value} 秒` : `${value.toFixed(1)} 秒`;
}

/** 生成“可读分镜 + 结构化 JSON”文本，作为分镜文本节点的正文。 */
export function renderStoryboard(shot: StoryboardShot, index: number, refs: ReadonlyMap<string, StoryboardNodeInfo>) {
  const payload = storyboardPayload(shot, index);
  const heading = [`## 镜头 ${payload.shotNumber}`, shot.title, shot.shotType, shot.cameraMove].filter(Boolean).join("｜");
  const lines: string[] = [heading];

  if (shot.sceneRef) lines.push(`**场景**：${referenceText(shot.sceneRef, refs)}`);
  if (payload.characterRefs.length) lines.push(`**角色**：${payload.characterRefs.map(id => referenceText(id, refs)).join("、")}`);
  if (payload.propRefs.length) lines.push(`**道具**：${payload.propRefs.map(id => referenceText(id, refs)).join("、")}`);
  lines.push(`**场景描述**：${shot.environment}`);
  if (shot.spaceRelation) lines.push(`**空间关系**：${shot.spaceRelation}`);
  lines.push(`**光线**：${shot.lighting.timeOfDay}，${shot.lighting.source}，${shot.lighting.tone}，主色：${shot.lighting.colorAnchors.join("、")}`);
  if (shot.appearance) lines.push(`**人物与装饰**：${shot.appearance}`);
  if (shot.microExpression) lines.push(`**微表情**：${shot.microExpression}`);
  lines.push(`**动作**：${shot.action}`);
  if (shot.endingFrame) lines.push(`**落幅**：${shot.endingFrame}`);
  if (shot.ambientMotion) lines.push(`**环境动态**：${shot.ambientMotion}`);
  if (shot.dialogue) lines.push(`**台词**：\n\n${shot.dialogue}`);
  if (shot.narration) lines.push(`**旁白**：\n\n${shot.narration}`);
  if (shot.durationHint !== undefined) lines.push(`**时长提示**：约 ${durationText(shot.durationHint)}`);

  lines.push(`### 结构化数据\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``);
  return lines.join("\n\n");
}
