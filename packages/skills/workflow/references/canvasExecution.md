# 画布执行

> **视频提示词使用边界：** 本文件只负责画布与真实模型参数/引用的执行，不参与 prompt 的创作。只要已有可执行剧本/时间轴且目标进入视频制作/生成/修订，必须先由主 `SKILL.md` 的“视频提示词路由锁存”按 A0.2 解析实际媒体模型（用户本轮明确选择优先，其次目标节点有效配置，再次媒体模型偏好，兜底 `listMediaModels({})`），再进入内嵌 PART A；**不得把五个画布读取工具、节点的 `node:getConfig` 或配置询问当作视频提示词之前的入口步骤。** 正式提示词必须先由 PART A 规划/定稿；本文件不得重新分段、改写任一 A9 模板格式、替换 Timeline、补表演/运镜/连续性规则。用户对画幅、分辨率、模式、音频等配置问题的回答只补充当前视频任务参数，不解除或重置路由。

只用本轮实际提供的工具操作当前 EasyVideoGen 画布。下面是当前合约；实时 `parameters` 是调用依据，宿主文档中的旧例不覆盖它。制作流程见入口，版本和结果记录见[状态与交付](stateAndDelivery.md)。

## 发现与绑定

`getCanvas({})` 只返回激活画布概览；需要类型或画布列表时传 `include: ["nodeTypes"]` 或 `["canvases"]`。用 `findCanvasNodes` 按名称、类型或选择状态定位目标；已知节点 ID 时直接用 `getCanvasNodes` 读取必要字段，`getCanvasEdges` 读取局部连接，`getNodeTools` 发现函数与完整 schema。节点类型可能带运行时前缀，不硬编码。

五个画布读取工具受条数和 64 KiB 体积限制，按 `hasMore` / `nextCursor` 继续分页；节点和连线每页最多扫描 2000 项，空结果但 `hasMore: true` 仍需继续。`totalNodes/totalEdges` 是画布总量而非命中数；`selectedOnly` 现场筛选，不是冻结快照。保持原查询参数，仅替换游标；游标失效重新查询。全图任务分批处理，上下文仅保留当前批次、摘要和游标。`getCanvasNodes` 默认只读 `label/type/position`，端口、正文和输出须显式选择 `ports/data/outputs`；`dataKeys` 仅在选择 `data` 时筛选字段。详情和函数查询的 `nodeIds` 每批最多 20 个，须先去重；移动、重命名、删除和连接每批最多 64 项。

顶层 `nextCursor` 仅用于保持原参数继续节点分页。处理节点任一 `truncated` 时，仅查询所属节点，使用该项路径及偏移，不携带原 `cursor`：`text` 用该项 `path` 和 `nextOffset` 作为 `textOffset` 续读；`entries` 改用 `valueOffset`，没有 `nextOffset` 表示该路径已到末尾。`depth/budget` 沿该项 `path` 缩小范围重新查询，不携带旧 `cursor`；对象/数组的 `valueLimit` 最多 100，字符串的 `textLimit` 最多 4000，正偏移必须指定 `path`。路径最多 64 层和 2048 JSON UTF-8 字节，每段最多 256 字符；`pathDepthLimit/pathBytesLimit/circular` 不可靠重复请求补齐，`keyTooLong` 可用返回的 `nextOffset` 作为 `valueOffset` 跳过该键继续，但被跳过的值仍未读取。不把截断内容当完整证据。

默认复用当前项目和目标画布。有既有台账时核对绑定；用户已明确切换目标则按其授权操作，含糊的“继续”遇到不同绑定先澄清。新建、切换、重命名成功后使用返回的绑定，不沿用旧 ID。

| 工具 | 当前参数形状 |
|---|---|
| `getCanvas` | `{include?:["canvases","nodeTypes"],cursor?,limit?,canvasId?}` |
| `findCanvasNodes` | `{query?,types?,selectedOnly?,cursor?,limit?,canvasId?}` |
| `getCanvasNodes` | `{nodeIds:[...],fields?:["label","type","position","ports","data","outputs"],dataKeys?,path?,valueOffset?,valueLimit?,textOffset?,textLimit?,cursor?,canvasId?}` |
| `getCanvasEdges` | `{nodeIds?:[...],direction?:"incoming"/"outgoing"/"both",cursor?,limit?,canvasId?}` |
| `getNodeTools` | `{nodeIds:[...],names?,cursor?,limit?,canvasId?}` |
| `addNode` | `{type, position:{x,y}, label?, data?}` |
| `nodeTools` | `{nodeId, name:"node:函数名", args:{...}}` |
| `connectNodes` | `{connections:[{source,sourceHandle,target,targetHandle,kind?}]}` |
| `moveNodes` | `{moves:[{nodeId,position:{x,y}}]}` |
| `renameNodes` | `{renames:[{nodeId,label}]}` |
| `deleteNodes` / `deleteEdges` | `{nodeIds:[...]}` / `{edgeIds:[...]}` |
| `addCanvas` / `switchCanvas` | `{name?}` / `{canvasId}` |
| `renameCanvas` | `{canvasId?,name}` |
| `fitCanvas` / `arrangeCanvas` | `{nodeIds?}` / `{}` |

批量修改按实际数量限制拆批。`addNode` 接受 `data`（任意 JSON，浅合入节点数据），血缘与组合信息经它写入；不接受指定 ID 或正文；用返回的 `node.id` 查询 `getNodeTools`，再按完整 schema 用 `nodeTools` 填内容，新增回执不包含函数清单。不要调用旧版单数移动/重命名工具，不直接写画布 JSON。

结构操作的 ID 回执可能缩略为最多 100 项：`arrangeCanvas` 另给 `arrangedCount`，`fitCanvas` 给 `nodeCount`，`deleteNodes` 给 `removedEdgeCount`。`truncated` 只影响返回 ID 列表，不表示只完成预览部分，不为获取完整回执重复操作；改用只读工具核对。`nodeTools` 返回具体业务函数的结果，不受上述五个读取工具的 64 KiB 上限约束。

按现有布局从左到右放内容、资产、片段，同阶段纵向排列，避免覆盖用户节点。用 `fitCanvas` 展示本轮成果；`arrangeCanvas` 会整理全部顶层节点，只在整幅整理属于用户范围时调用。当前没有分组工具，不伪造分组接口。

## 内容与素材节点

- 文本使用该节点实际注册的 `node:setText({text})`。成功后用 `getCanvasNodes({ nodeIds: [目标ID], fields: ["data"], dataKeys: ["textPath"] })` 回读路径，读取对应正文核对并登记；`setText` 当前只返回正文，不返回路径。需要查看当前内存正文时用 `getCanvasNodes` 的 `path: ["outputs", "text", "value"]` 分段读取；持久化画布 JSON 不保存这份内联正文，不能据此判断文本为空。
- 正文由节点编辑与保存，不直接写其 `textPath` 绕过界面。状态文件和版本快照用实际文本文件工具保存；快照不作为第二份可编辑正文。
- 素材通过发现的 `node:setImage`、`node:setVideo`、`node:setAudio` 挂载，当前为 `{path,mimeType,mode?}`；`mode` 缺省为 `active`（直接替换当前输出），传 `"candidate"` 只登记候选版本、不动当前输出，再由 Agent 读取节点的 `data.versions` 核对，并用节点的 `acceptVersion` 采用或 `rejectVersion` 归档候选。`path` 使用工作区相对路径，指向本工作区实际存在、可读取的文件，不能填写预期输出或外部尚未导入的路径。
- 新图以图片生成节点制作，已采用的图优先用图片素材节点固定。下一版使用新候选生成节点，保留已采用节点和连接；不为重生成替换仍被下游引用的源节点。
- 当前文本节点没有 Agent 可调用的 `generateText`，文字由助手完成后写入。文件工具不保证支持视频理解或二进制复制，具体边界见[交付](stateAndDelivery.md)。

## 血缘与版本

画布用 `data.lineage` 与 `data.provenance` 记录产物来源，与连线分工：普通连线（flow 边）决定生成输入；`kind: "derived"` 的连线只表达血缘、虚线渲染、不进入生成输入。自动落点的生成结果已由宿主写入这些字段；手工操作沿用同一结构，不自造字段名。`lineage` 形状为 `{schema:1, lineageId, role, version, derivedFrom:[{nodeId,version?,handle?}], producedBy?:{kind,tool?,model?,prompt?,at}, variant?}`；`role` 取 `brief`/`segmentText`/`keyframe`/`segmentVideo`/`merge`/`logo`/`derivedVideo`，新语义追加新词，不改旧词含义。

| 场景 | 操作 |
|---|---|
| 新逻辑产物（新 brief、新片段、新素材） | `addNode` 新建节点，`data.lineage` 取新 `lineageId`，`derivedFrom` 列来源节点，实际输入用 flow 边连接 |
| 同一位置重新生成（重生视频/图/音） | 对原节点调 `node:setVideo`/`node:setImage`/`node:setAudio` 并带 `mode: "candidate"`，不新建节点 |
| 同时保留多个候选 | 新建节点，沿用同一 `lineageId`，标 `variant: true` |

三条硬规则：

1. 读前再写：改动前先 `getCanvasNodes` 读目标节点的 `data.lineage`/`data.versions`，确认当前槽位与版本再动手，不把记忆中的节点状态当依据。
2. 每次 `node:setVideo`/`node:setImage`/`node:setAudio` 都登记一条版本；默认 `active` 直接替换当前输出、下游随之指向新版本，需要先让用户挑的传 `mode: "candidate"`。
3. 成片只能通过时间轴导出；若时间轴不可用，明确告知用户而不是伪造合成结果。禁止把片段路径或过程产物登记为已导出的成片。

角色锚点节点的输出图同样登记版本；关键帧与视频的 provenance 记录实际引用的角色节点和版本。角色锚点更新后，旧关键帧会显示「上游已更新」：先向用户报告受影响的镜头与版本变化（如 v1 → v2），由用户决定是否重生，不得静默沿用旧版本或自动重做。资产 ID、版本与校验状态只留在节点元数据，不写进供应商 Prompt。

## 真实引用与提示词

先用 `getCanvasNodes` 的 `ports` 检查源/目标端口的 ID、方向、类型，用 `getCanvasEdges` 检查已有连接。只把本段采用的媒体接给生成节点，不用连线表示阶段、批准或依赖索引。上游还在生成或未采用的候选不能成为正式参考。

生成节点的 `prompt` 仍是本次执行提示词补充入口，通过 `node:setPrompt({prompt})` 写入。流水线模式下，正式 A9 正文不能手写或用普通文本函数直接写入，必须调用文本节点的 `node:compileShotPrompt`，用本次提交的同一份 ShotIR 编译；该函数会保存 `sourceVersion=2`、`shotPlanHash`、`promptHash`、adapter、mode/模型、首帧条件与角色图片槽位签名，并自动加入 `<!-- easyvideogen:final-prompt -->` 标记。编译不是用户确认；然后用 flow edge 连到对应视频生成节点的 `in` 输入端口。带 `targetNodeId` 生成时，只有与本次签名完全一致的同源节点才作为最终 Prompt 来源（正文被修改、槽位/模型/adapter 变化时旧正文不得复用，会重新编译或返回 UPSTREAM_PROMPT_STALE）；多个同源或标记节点直接报错，不猜测。一个同源节点加普通文本时只使用同源节点；角色设定、草案、风格说明、资产描述等普通文本不参与拼接。最终 Prompt（含本次引用绑定与角色图片槽位）会在生成确认卡中完整展示，只有用户明确批准后才计费；编译、节点工具和布尔字段都不能代替用户确认。`upstreamText` 只控制读取策略：auto 有同源正文时使用，否则由 ShotIR 编译；always 必须带 `targetNodeId` 且存在同源正文，否则返回 UPSTREAM_PROMPT_STALE；never 不读，直接由 ShotIR 编译。ShotIR 的机位、持手与道具持有人必须与 A9 正文同源，提交入口会一并校验，高置信冲突在生成前阻断。直接调用时也必须传 `targetNodeId` 指向该已连好正式提示词线的视频生成节点，不要再手动把文本复制进 `prompt` 参数。仍然禁止两类连线：把整本剧本或超大文档一股脑挂到每个镜头节点（应按片段拆分），以及与生成无关的装饰性连线。Agent 直接生成后补建文本节点做事后标注，只是可选的记录行为，不再当作推荐路径；现有无关 STRING 引用在已授权编辑范围内移除，否则说明影响后暂停该生成。

当供应商/画布接口实际使用 `{{ref N}}` 作为传输引用时，`{{ref N}}` 只能对应本次真实连接顺序与类型，不能把计划清单顺序当作真实顺序。**这属于执行层映射，不授权把 PART A 已定稿 `Reference binding` 的原始节点/资产句柄改写成另一套用户可见提示词格式。** 当前需分批读取现场数据还原顺序，不存在 `getReferences` 工具：

1. 用 `getCanvasEdges({ nodeIds: [目标ID], direction: "incoming" })` 分页读取全部入边，保持返回顺序，筛选实际输入端口的边。用 `getCanvasNodes` 显式指定 `fields: ["ports", "outputs"]` 分批核对源节点，确认源端口存在且类型兼容，从 `outputs[sourceHandle]` 取实际内容，按截断信息补齐必要字段。
2. 用 `getCanvasNodes` 的 `fields: ["data"], dataKeys: ["referenceOrder"]` 读取目标排序。以 `encodeURIComponent(JSON.stringify([source,sourceHandle]))` 为键，按 `data.referenceOrder[目标端口]` 中的位置稳定排序；没有列入的排最后并保留原入边顺序。仅在字段完整且确实不存在排序记录时按有效入边顺序。
3. 排序后第 N 项对应 `{{ref N}}`，不同类型共用编号。输出未就绪的输入仍占位并阻止生成，不能把空项删掉后继续套编号。节点/端口类型兼容性以运行时返回为准。

无法取得完整输入或证明顺序时保留提示词草稿并说明待核实项，不猜编号。

当前画布统一给引用编号，而部分供应商适配按图片、视频、音频重新组织请求。默认采用真实图片资产加已确认的原生声音方案；确需混合媒体时，必须核实画布顺序与实际模型/适配的对应关系。不能证明一致时停在“待引用映射确认”，说明具体冲突；不得静默丢掉指定音频、改模式或假称编号正确。

首帧、尾帧有明确语义，顺序变化可能交换作用。只有用户选择该路线且真实能力支持时使用，核对具体输入槽位；不强制所有片段抽尾帧。连接或参考来源变化后重新核对引用和提示词，原授权不自动覆盖变化后的执行方案。

## 配置询问不得截断视频提示词

- 本文件中的配置核实只允许发生在主 `SKILL.md` 已按 A0.2 解析出实际媒体模型、并进入 PART A 之后。模型解析优先用户本轮明确选择，其次目标 videoGenerationNode 的有效配置，再次媒体模型偏好，兜底 `listMediaModels({})`；本文件不得自行选择默认模型，也不得追问模型版本号。
- 若宿主必须向用户确认 `ratio`、`resolution`、`mode`、`generateAudio`、provider 等执行参数，提问和用户回答都属于同一视频任务的执行参数补充。回答后继续使用 PART A 已规划/定稿的提示词，不重新进入通用工作流。
- 若用户在配置回答中明确把模型改为另一个可用模型，这属于 A0.2 输入更新：回到 PART A 按新模型重新选择 A9 模板并改写受影响的正式提示词，然后再回本文件执行；不得仅在节点配置层换模型而继续使用旧模型的提示词外壳。
- 若实时能力不支持 PART A 目标模型，报告能力冲突；不得静默采用节点默认模型。

## 生成前准备

1. 调用当前节点的 `node:getConfig`，核实可用模型、模式、参考类型与数量、画幅、图片尺寸或视频时长/分辨率、原生声音及音频输入能力。图片和视频的规格分开判断，不沿用不相关的默认值。
2. 先接好实际素材，再读取当前匹配模式。通过 `node:setConfig` 设置配置：图片字段按 schema 使用 `providerId/modelId/size/ratio`；视频使用 `providerId/modelId/duration/resolution/ratio/mode/generateAudio`。只传所需且支持的字段，`providerId` 与 `modelId` 成对提供，mode 使用实际返回值。
3. 写入完整提示词，再读配置与画布，核对实际 prompt、引用、规格和调用前 output。缺必要参考就停该生成并继续文稿；不能静默将图生图或多参改成无参考模式。
4. 固定本批方案：对象、数量、完整提示词、参数、参考文件与用途/顺序、执行次数和失败重试上限；在制作参数确认中一次展示并取得本批消耗授权。算力无法查询时明确未知，不把对话 Token 当媒体消耗，不在每个节点重复请求同一授权。
5. **临执行复核。** 用户作出关键决策后，读取当前画布与配置，比对授权方案，包含节点、提示词、模式、声音、引用与数量。若发生变化，沿用仍匹配的对象；受影响对象重新展示差异并核对授权。不要以“已确认”执行界面后来被修改的配置。
6. 主闭环经直连 `generateImage` / `generateVideo` 调用实际生成；视频流水线传入已接好文本入边的 `targetNodeId`，等待持久任务终态并由宿主应用结果。`nodeTools` 后台生成只用于手动画布操作或明确兼容路径，不与直连任务重复驱动同一片段。

读回与执行不是宿主提供的原子操作。复核后仍发生并发编辑时，本次输出不能仅凭当前 prompt 归因；保留尝试快照，标注依据待核实，不能承诺完全消除并发竞态。

## 生成中与结果回读

直连任务等待真实终态，结果先由宿主应用回目标节点并确认可读，再交回 Agent。记录每次尝试及旧输出。同一已授权批次中，不依赖待生成结果的节点可并行；依赖基础图、变体或前段采用结果的节点必须等待，不把依赖链当作独立批次。

活跃会话在结果可读后自动继续后续制作，不要求用户回复“继续”。节点后台兼容路径的完成通知同样先等输出就绪再唤醒原会话；服务重启或会话未激活时从持久任务和原会话待续事件恢复，界面桥可用后自动续跑。不得伪造后台跟进、无限轮询或把旧文件当新结果。

系统恢复或节点结果通知到达后用 `getCanvasNodes` 读取相关节点的 `outputs` 和必要 `data`，核对新输出、实际文件以及用户是否期间手动生成或替换过素材。新路径只是证据之一，不能自动证明它属于本次方案；归属不清时询问这次输出对应哪次生成，先不下游采用。

按任务真实合约处理完成、失败和结果，仍保留采用与质量检查。不得臆造 API、jobId 或自动唤醒；页面或连接断开不等于用户取消，已授权媒体任务继续执行，只有显式停止才取消对应任务。

结果能读取时按实际能力检查；视频采用和下一片段接戏见[状态与交付](stateAndDelivery.md)。只有实际确认采用的文件才固定为素材节点，引用能力不足或用户选择外部制作时，给最少必要导入要求，不强制外部平台。
