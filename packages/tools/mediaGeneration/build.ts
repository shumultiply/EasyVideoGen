import { createToolConfig } from "@easyvideogen/tools-scaffold";

await createToolConfig({
  name: "mediaGeneration",
  displayName: "媒体生成",
  description: "查询已配置的媒体模型，生成图片或视频并保存到工作区。",
  author: "EasyVideoGen",
  github: "https://github.com/shumultiply/EasyVideoGen",
  prompt: `生成前读取目标节点配置并调用 listMediaModels 核对真实能力；确认方式、参数口径与提示词工艺以系统规则和当前技能为准，本工具不重复。
参考图片、视频、音频及首尾帧使用已存在的工作区相对路径，并确认所选模型支持相应输入。附件消息只提供文件信息，不表示模型已经看过图片或播放过视频。
调用可能立即成功并返回已保存的文件路径，也可能前台等待后返回 pending（status=running，表示任务已受理但仍在途，不是完成也不是失败）；返回 pending 时不要重复提交或轮询，运行时会等待结算、登记与落点，由任务通知把真实结果交回。成功以实际产物与落点回执为准，失败或被拒先按原因修正；参数错误会一次列出可修正项。只生成用户要求的数量与范围，优先复用已有结果，避免重复消耗算力。
本轮具备画布节点工具且用户在节点内制作时，使用该节点注册的生成函数；独立素材制作使用本轮可用的媒体生成工具。两条入口都会落回目标节点，不要用两种入口重复生成同一片段。除非用户明确要求对话直出，否则统一在画布中处理。
生成画布资源时传 title（优先使用分镜标题或镜头名）或 shotNumber 作为节点显示名；不要依赖 prompt 前缀命名，也不要用同名覆盖已有文件。
同一镜头重生成时传稳定的 shotId：若该 shotId 唯一命中已有生成节点，默认写回该节点并追加新的 active 版本，旧版本保留在版本记录，不新建节点；只有用户明确要求新增独立节点或候选时才传 newNode: true。工具回执会给出实际写回或新建的节点与版本，向用户汇报“已覆盖/已更新”时必须以回执为准，没有写回回执不得声称已覆盖旧镜头。
分镜已写入 sceneRef、characterRefs、propRefs 并完成素材对应后，生成准备链会读取这些节点当前的 active 图片，自动形成 images/referenceOrder/subjectId；不要再手工复制一份图片列表，也不要在显式 images/referenceOrder 中给出与分镜绑定冲突的素材。`,
  configRules: [
    { type: "switch", field: "allowImage", title: "允许 AI 生成图片", value: true, props: { "aria-label": "允许 AI 生成图片" } },
    { type: "switch", field: "allowVideo", title: "允许 AI 生成视频", value: true, props: { "aria-label": "允许 AI 生成视频" } },
  ],
}, import.meta.url);
