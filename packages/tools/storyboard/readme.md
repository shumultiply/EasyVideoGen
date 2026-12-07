# 结构化分镜

`storyboardUpsert` 把 Agent 规划好的镜头写成分镜文本节点，并在写入前校验场景、角色、道具引用。

## 输入

```ts
{
  shots: [{
    nodeId?: string,          // 传入则更新该文本节点；省略则新建
    shotNumber?: number,      // 省略时按数组顺序从 1 开始
    title?: string,
    sceneRef?: string,        // 场景节点 ID
    characterRefs?: string[], // 角色节点 ID，默认 []
    propRefs?: string[],      // 道具节点 ID，默认 []
    shotType: "大远景" | "远景" | "全景" | "中景" | "近景" | "特写" | "大特写" | "过肩镜",
    cameraMove: "固定" | "推" | "拉" | "摇" | "移" | "跟拍" | "升降" | "环绕",
    // 以下三项必填，缺失会被 Zod 拒绝
    environment: string,      // 场景完整描述：地点+空间布局+环境细节，写具体名词清单
    lighting: {
      timeOfDay: "黎明" | "清晨" | "上午" | "正午" | "下午" | "黄昏" | "夜晚" | "深夜",
      source: string,         // 光源与光质，写具体（如「左侧窗户自然光，柔和散射」）
      tone: "冷" | "暖" | "冷暖对比" | "中性",
      colorAnchors: string[], // 3-5 个主色锚点，具体色名或 Hex
    },
    action: string,           // 主体动作，按先后节拍写可见动作；情绪转成可见动作
    dialogue?: string,
    narration?: string,
    durationHint?: number,    // 秒，只写入文本
  }]
}
```

镜头对象是严格结构：出现未声明的键会被拒绝。

每个镜头写入一个 `remote-textNode`。正文包含可读分镜和一段 ` ```json ` 结构化数据（`schema` 为 `1`）。标题行是「镜头 N｜标题｜景别｜运镜」；字段行中场景描述、光线、动作必定输出，场景、角色、道具、台词、旁白、时长提示按需输出。

## 引用校验

工具通过 `getCanvasNodes` 读取 `sceneRef`、`characterRefs`、`propRefs`，确认节点在激活画布上真实存在。只要有一个 ID 缺失，整批拒绝并列出缺失 ID 及其所在镜头字段，不会写入部分节点。引用校验只判断存在性，场景/角色/道具是否适合当前镜头仍由 Agent 根据画布内容核对。

## 更新

传入 `nodeId` 时，工具确认目标是 `remote-textNode`，再调用节点的 `node:setText` 改写正文，保留节点位置、显示名和连线。`nodeId` 不存在或不是文本节点时整批拒绝。

## 返回值

```json
{
  "canvasId": "canvas.json",
  "nodeIds": ["..."],
  "shots": [{ "nodeId": "...", "shotNumber": 1, "action": "created" }]
}
```

## 枚举来源

景别与运镜术语取自 `packages/skills/workflow/references/shotCraft.md`，并覆盖 `packages/skills/workflow/SKILL.md` A7.3 的常用景别。不要在调用时自造术语。
