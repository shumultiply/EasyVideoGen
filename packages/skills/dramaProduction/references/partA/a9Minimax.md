### A9.3 MiniMax（H3 / H3-Max / Hailuo-2.3 / I2V-01-Director）

MiniMax 的正文按 adapter 版本分派，不能共用一套外壳：

- `MiniMax-H3` / `MiniMax-H3-Max`：`minimax.v2`，正文 profile 为 `minimaxH3Base` 或 `minimaxH3Reference`；H3 4–15s、768P/2K，H3-Max 5–15s、480P/768P。
- `MiniMax-Hailuo-2.3`：`minimax.v1`，text / singleImage；6s 支持 768P、1080P，10s 仅 768P。
- `I2V-01-Director`：`minimax.v1`，only singleImage；6s、720P。

最终正文由共享编译器按 adapter.prompt 编译：直接向 `generateVideo` / `generateMediaBatch` 提交同一份 ShotIR 时由生成工具编译；需要文本节点复用、预览或同源正文时再用 `node:compileShotPrompt`，两者共用同一编译器。不手写厂商协议。模型能力以 `listMediaModels` 与目标节点真实配置为准；本模板的数字只是常用档位。

#### A9.3.1 H3 基础模式（text / singleImage / startEndRequired）

只写三个固定字段，运镜写成镜头内的自然语言，不使用 V1 方括号：

```text
[首帧/首尾帧任务先写一行官方对齐说明；T2V 省略]
For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.

integrated_multimodal_description: [Shot 1] 写风格、构图、主体外观与位置、场景与关键道具、动作与反应、镜头运动、说话人 (S1) 与 <d>[Chinese] 原文对白</d>、同步画内声。后续镜头写 [Shot 2] At 00:03.500, ...。

overall_soundscape: 1–4 句环境声、动作拟音和非语言人声；对白与画内音乐已在上一字段时不重复；只有用户明确要求全片静音才写 N/A。

non_diegetic_music: 1–3 句只有观众能听见的配乐；没有时写 N/A。
```

约束：

- 运镜写成 `The camera pushes in at slow speed...` 这类自然语言，不写 `[Push in]`。
- 说话人用稳定 `(S1)`、`(S2)`；对白只放 `<d>[语言] 原文</d>`，不改词、不翻译。
- 首帧任务从画面已有信息开始，先锚定再写后续变化；首尾帧任务写中间运动路径，不重复两张静态图。
- H3 官方支持 `generate_audio`（默认 `true`），是否出声由请求参数控制；除用户明确要求无声外按有声生成，声音与对白的正文写法仍按本节规范；`watermark` 不写正文。

#### A9.3.2 H3 全参考模式（参考数组 mode）

只写六个固定段落；标签只使用真实参考槽位：

```text
subject_definitions:
<Subject 1> is 角色名 from <Picture 1>.
<Picture 2> is the scene reference image.

summary:
[reference generation] 一句话概括目标视频、主体和参考关系。

retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - 身份来自参考图，服装、动作和场景按本镜重排。

detailed_description:
[Shot 1] 按播放顺序写画面、动作、镜头、声音、对白与参考标签生效位置；对话用 (S1) 和 <d>。

overall_soundscape: ...

non_diegetic_music: ...
```

约束：

- `<Subject N>` 只能取该角色真实的 `reference_image` 槽位，并且必须有稳定 `subjectId` 或可证明的 active 角色锚点；首帧、尾帧、场景图、产品图、视频和音频都不得占用角色槽位。
- 场景/产品等非角色图片用 `<Picture N>`；不要把所有图片都写成 Subject。
- 单角色单图可以安全回退到 `<Subject 1>`；混合图片无法证明身份时先补 `referenceOrder.subjectId`，不按数组下标猜。
- `<d>` 内只放用户原文，语言标签固定在方括号内；同一说话人跨镜保持同一个 `(Sx)`。
- 不把本项目的 `Objective`、`Immutable locks`、`Preserve`、`Avoid` 外壳写进 H3 正文；H3 只认上述官方字段。

#### A9.3.3 MiniMax V1（Hailuo-2.3 / I2V-01-Director）

- 运镜只使用 15 条官方方括号指令：`[Truck left]`、`[Truck right]`、`[Pan left]`、`[Pan right]`、`[Push in]`、`[Pull out]`、`[Pedestal up]`、`[Pedestal down]`、`[Tilt up]`、`[Tilt down]`、`[Zoom in]`、`[Zoom out]`、`[Shake]`、`[Tracking shot]`、`[Static shot]`。
- 一个方括号内最多 3 条同时生效；需要先后顺序时用 `then` 连接。
- `MiniMax-Hailuo-2.3` 可以文生视频，不强制首帧；`I2V-01-Director` 必须提供首帧。
- V1 没有参考图数组，不写多参考 `Reference binding`，不把 H3 六段结构套到 V1。
- 图生视频只写首帧之后的变化和运动，不重描首帧已有的外观、服装、道具与光线。
- 声音按模型能力写；V1 没有原生音频请求字段时只作后期参考，不声称模型已生成声音。
