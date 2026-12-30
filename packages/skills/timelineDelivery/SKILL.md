---
name: timelineDelivery
description: 时间轴交付闭环：从读取、预览、原子提交、读回、撤销，到单帧核对、OTIO 交换与成片导出。需要改时间轴、核对 Agent 自己改后的画面、或交付成片/交换工程时使用。
metadata:
  version: "1.0.0"
  displayName: 时间轴交付
  author: EasyVideoGen
---

# 时间轴交付

本技能只负责“时间轴 -> 可核对成片/交换工程”的闭环，不教如何生成素材、写分镜或调模型参数。

> 模式规则：无人值守模式由主 Agent 按当前有效用户要求完成同一质量门自检并采用推荐方案继续，不等待人工确认；真实付费、权限与不可逆操作的授权由服务端门禁判断。无人值守下工具返回 delegatedToAgent 表示决定已交还主 Agent，不是跳过或失败。
>
> 审阅规则：批量时间轴修改按工具要求先预览并在入轨前取得实际授权；用户明确要求先审时展示完整 diff 并等答复后再用同一个 `previewId` 提交。普通“继续”不构成新的付费或覆盖授权。

## 什么时候用

- 要插入、移动、裁剪、切分、删除、改属性或整批修改时间轴。
- Agent 改完后要确认画面、字幕或音轨真的变成了预期，而不是只看 JSON。
- 要导出成片、只导出一段、或导出 `.otio` 给 Resolve/Premiere 继续剪。
- 要核对交付前的静音、黑帧、重复帧、响度或全解码结果。

## 固定流程

1. **先读**：`getTimeline` 取 `timebase`、`draftRevision`、`documentRevision`、`clipId` 与片段实际字段。面板打开时读用户当前草稿，不要读磁盘旧版。
2. **先预览**：所有批量修改先 `previewTimelineEdits`。普通模式把完整 diff 给用户看并等待确认，再用同一个 `previewId` 提交；无人值守模式由主 Agent 按当前有效用户要求自检 diff 后，用同一个 `previewId` 提交，不等待人工确认。中途有人工编辑会返回冲突，重新读取再预览。
3. **一次提交**：同一批修改走 `applyTimelineEdits`，一次 CAS 落盘、一条撤销记录；不要逐条提交再拼。
4. **读回**：提交后用 `getClip`/`getTimeline` 核对实际字段与受影响片段，不把“提交成功”当成“改对了”。
5. **看帧**：需要核对画面/字幕时用 `renderTimelineFrame` 在关键时间点出 PNG，再读取图片；不要凭文件名或时长猜画面。
6. **撤销**：只撤销自己刚提交且中途无人工编辑的事务；`undoTimeline` 带 `transactionId`，冲突时停下重新读取，不重试覆盖。
7. **交付**：`exportTimeline` 必须显式提交 `targetRatio` 与交付合同；只导一段传 `rangeStartTicks/rangeEndTicks`；导出回执的 revision、`decodeVerified`、warnings 要如实转述。
8. **交换**：需要离开 EVG 继续剪时用 `exportTimelineOtio` 或 `POST /api/timeline/exportOtio`，说明 OTIO 只覆盖轨道/片段/源引用/裁剪/空隙，文字转 marker，转场/变换/关键帧不承诺往返。

## 质量核对

- 静音/对白缺失：`detectSilence`（ffmpeg 插件）先看区间，再决定是否剪；不要自动删片段。
- 场景/节奏：`detectScenes` 只给切换时间点，是否重排由用户目标决定。
- 响度：`analyzeLoudness` 给平均/峰值分贝；更严格的 LUFS/true peak 需另行说明当前工具限制。
- 成片技术门禁：全解码失败、坏帧、规格不符、静音但合同声明有声，都不能判通过；如实报“未交付/待复核”。

## 边界

- 不改源素材，不覆盖当前有效要求之外或用户未确认的版本（无人值守按当前有效要求自检）；写入前保留可撤销记录。
- 不把预览 diff 当最终结果，不跳过读回。
- 不为了“完成”删字幕、去声音或跳过缺失素材；这些必须用户明确同意。
- 面板未打开时用 `canvasPath` 走无界面宿主；显式画布与当前面板不一致时按目标画布处理，不静默改当前画布。
