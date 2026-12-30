import { z } from "zod";
import { markerColorPattern, maxMarkerLabelLength } from "./types.ts";
import { timelinePureEditNames, type TimelinePureEditName } from "./editNames.ts";

/**
 * 跨端共享的纯编辑命令注册表。
 *
 * - 命令白名单在 editNames.ts：哪些命令能进原子批次；
 * - 执行语义在 ops.ts / editCommands.ts：命令怎么改时间轴；
 * - 参数结构与面向 Agent 的说明集中在本文件：内置 Agent 用它生成工具定义与 JSON schema，
 *   Web 端需要展示或校验命令参数时读同一份，不再各自维护一份靠命令名对齐。
 */

/** 时间轴 tick 参数工厂；服务端非纯编辑工具与这里的命令 schema 共用同一份单位说明。 */
export const timelineEditTicks = (label: string) =>
  z.number().int().min(0).describe(`${label}，单位为时间轴 tick；用 getTimeline 返回的 timebase 换算秒数`);

export const timelineEditAssetRef = z.strictObject({
  assetId: z.string().trim().min(1).max(4096).describe("资产 id；可直接复用 getTimeline 中已有片段的 assetRef.assetId"),
  kind: z.enum(["video", "audio", "image", "text", "timeline"])
    .describe("资产原生类型；timeline 表示嵌套序列，只能插入视频轨，并必须提供 canvasPath"),
  canvasPath: z.string().min(1).max(4096).optional()
    .describe("资产来源画布的工作区相对路径；kind=timeline 时必填，指向被嵌套的画布"),
  timelineName: z.string().trim().min(1).max(500).optional().describe("嵌套序列的显示名，只用于界面展示"),
  nodeId: z.string().min(1).max(256).optional().describe("产出该资产的画布节点 id"),
  shotId: z.string().trim().min(1).max(128).optional().describe("该资产所属的稳定镜头 id"),
  path: z.string().min(1).max(4096).optional().describe("资产文件的工作区相对路径，例如 assets/<id>/video.mp4"),
  mimeType: z.string().min(1).max(256).optional(),
  sourceDurationTicks: z.number().int().positive().optional().describe("源媒体总时长（tick）；已知时用于校验 trimOut 不越界"),
  requestedDurationSeconds: z.number().finite().positive().max(14400).optional()
    .describe("已授权的请求时长（秒），只记录授权，不用它截断产物；默认按真实源时长插轴。未知时不要填"),
});
export type TimelineEditAssetRef = z.output<typeof timelineEditAssetRef>;

const easingKinds = ["linear", "easeIn", "easeOut", "easeInOut", "step"] as const;

/** 自定义贝塞尔缓动：控制点 x 0..1 保证时间轴单调，y -1..2 允许过冲/回弹。 */
const bezierEasing = z.strictObject({
  type: z.literal("bezier").describe("固定为 \"bezier\"，表示自定义三次贝塞尔曲线"),
  x1: z.number().finite().min(0).max(1).describe("第一控制点 x，0..1"),
  y1: z.number().finite().min(-1).max(2).describe("第一控制点 y，-1..2，可表达过冲/回弹"),
  x2: z.number().finite().min(0).max(1).describe("第二控制点 x，0..1"),
  y2: z.number().finite().min(-1).max(2).describe("第二控制点 y，-1..2，可表达过冲/回弹"),
});

/** 缓动参数：内置枚举或自定义贝塞尔对象；关键帧、片段转场、接缝转场共用。 */
const timelineEasing = z.union([z.enum(easingKinds), bezierEasing])
  .describe("缓动：内置枚举 linear/easeIn/easeOut/easeInOut/step，或 { type: \"bezier\", x1, y1, x2, y2 } 自定义三次贝塞尔");

const point = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
const transform = z.strictObject({
  position: point.optional().describe("中心点，0..1 归一化坐标"),
  scale: point.optional().describe("相对原始尺寸的缩放倍数"),
  rotation: z.number().finite().optional().describe("顺时针旋转角度（度）"),
  opacity: z.number().min(0).max(1).optional(),
  anchor: point.optional().describe("变换锚点，0..1"),
});
const transition = z.strictObject({
  kind: z.enum(["fade", "crossfade", "slide", "wipe", "dipToBlack"]).describe("fade 淡入淡出；crossfade 与下层画面叠化；slide 按 direction 滑入；wipe 按 direction 揭开；dipToBlack 全画幅黑场"),
  durationTicks: z.number().int().positive().describe("转场时长（tick），不得超过片段时长"),
  easing: timelineEasing.optional(),
  direction: z.enum(["left", "right", "up", "down"]).optional(),
});
const audioFadeSettings = z.strictObject({
  fadeInTicks: z.number().int().min(0).optional().describe("音频淡入 tick；0 移除该侧，省略保持现有值"),
  fadeOutTicks: z.number().int().min(0).optional().describe("音频淡出 tick；0 移除该侧，省略保持现有值"),
}).refine(value => value.fadeInTicks !== undefined || value.fadeOutTicks !== undefined, "至少提供一个淡入/淡出字段");
const subtitleStyle = z.strictObject({
  fontSizePx: z.number().finite().min(8).max(200).optional().describe("基础字号（像素），缺省 44"),
  lineHeight: z.number().finite().min(0.5).max(3).optional().describe("多行行距倍数，缺省 1.2"),
  alignment: z.enum(["left", "center", "right"]).optional().describe("贴底时的横向对齐，缺省 center"),
  marginVPx: z.number().finite().min(0).max(4096).optional().describe("底部安全区（像素）；0 表示沿用片段位置"),
  outlinePx: z.number().finite().min(0).max(8).optional().describe("描边宽度（像素），缺省 0"),
  bold: z.boolean().optional().describe("是否加粗，缺省 false"),
  secondaryLine: z.string().max(2000).optional().describe("双语副行；空字符串表示该条不显示副行"),
});
const clipSettings = z.strictObject({
  name: z.string().max(500).nullable().optional().describe("片段显示名；null 或空字符串表示移除"),
  text: z.string().max(2000).nullable().optional().describe("文字/字幕正文；null 移除并回退显示名，空字符串表示空正文占位"),
  enabled: z.boolean().optional().describe("false 时保留数据但不参与播放和导出"),
  reverse: z.boolean().nullable().optional().describe("true 整段源窗口倒放，可与 speed 叠加；false 或 null 清除。文字片段不支持"),
  freeze: z.boolean().nullable().optional().describe("true 画面定格在入点那一帧、声音照常播放；false 或 null 清除。文字片段与嵌套序列片段不支持，与 reverse 互斥，且只允许 1 倍速"),
  volume: z.number().min(0).finite().nullable().optional().describe("片段音量倍数；null 恢复默认 1"),
  audioFade: audioFadeSettings.nullable().optional().describe("独立音频淡入/淡出；null 移除；缺省回退画面转场的 fade"),
  transform: transform.nullable().optional().describe("静态变换整体替换；null 移除"),
  transition: transition.nullable().optional().describe("入场/转场整体替换；null 移除"),
  textStyle: subtitleStyle.nullable().optional().describe("逐条字幕样式整体替换，只用于文字片段；null 或空对象移除并回落到时间轴级样式"),
  followsClipId: z.string().trim().min(1).max(256).nullable().optional()
    .describe("跟随的源片段 id：源片段移动、裁剪、切分时该字幕起点同步到「源片段起点 + followOffsetTicks」；null 或空串解除跟随。只有文字片段能跟随，源片段必须是视频/音频/图片片段，且不能自己再跟随其他片段（只支持单层）"),
  followOffsetTicks: z.number().int().min(0).optional()
    .describe("相对被跟随片段起点的偏移（tick），缺省 0；只对已设置 followsClipId 的文字片段生效"),
}).refine(value => Object.keys(value).length > 0, "至少提供一个要修改的字段");

const placementMode = z.enum(["auto", "fit", "free", "overwrite"]).optional()
  .describe("落位模式，默认 auto：起点与已有片段重叠时按目标轨插入，把该点之后的片段整体后推并保留原有空隙。fit 关掉后推，只放进足够长的空隙，放不下则失败。free 关掉后推，把起点投影到最近合法位置。overwrite 用新区间覆盖目标轨：被完全盖住的片段删除，压到头部/尾部的裁掉对应部分，横跨整个新区间的切成左右两段（需要足够源窗口）。");
const animationProperty = z.enum(["position.x", "position.y", "scale.x", "scale.y", "rotation", "opacity", "volume"])
  .describe("动画属性通道");

/** 一条纯编辑命令的跨端定义：Agent 工具名/文案/参数 schema 都从这里生成。 */
export interface TimelineEditDefinition {
  name: TimelinePureEditName;
  label: string;
  description: string;
  parameters: z.ZodType;
}

const insertClip: TimelineEditDefinition = {
  name: "insertClip",
  label: "插入片段",
  description: "把画布或工作区资产插入时间轴；assetRef.kind=timeline 表示插入嵌套序列，canvasPath 指向被嵌套的画布，只能放视频轨。省略 targetTrackId 时自动选择空闲同类型轨，没有可放下的轨道则报错（显式创建时传 allowNewTrack:true 才会新建同类型轨）。落位由 mode 决定：auto（默认）在起点被占用时按目标轨插入，把后推点之后的片段整体后移；fit 只放进足够长的空隙，放不下则失败；free 投影到最近合法位置；overwrite 覆盖目标区间：被完全盖住的片段删除，压到头部/尾部的裁掉对应部分，横跨整个新区间的切成左右两段。返回轨道 id 与片段 id。",
  parameters: z.strictObject({
    targetTrackId: z.string().min(1).max(256).optional().describe("指定轨道；省略时自动选择空闲的同类型轨道，没有可放下的轨道则报错（显式创建时传 allowNewTrack:true）"),
    trackKind: z.enum(["video", "audio", "text", "effect"]),
    assetRef: timelineEditAssetRef,
    name: z.string().trim().min(1).max(500).optional(),
    text: z.string().max(2000).optional().describe("文字/字幕正文；文字轨插入字幕时填写；空字符串表示空正文占位，缺省回退 name"),
    startTicks: timelineEditTicks("片段起点"),
    durationTicks: z.number().int().positive().describe("时间轴上的片段时长（tick），必须大于 0"),
    trimInTicks: z.number().int().min(0).optional().describe("源媒体入点（tick），默认 0"),
    mode: placementMode,
    allowNewTrack: z.boolean().optional().describe("省略 targetTrackId 且现有轨都放不下时是否新建同类型轨；默认 false（报错），显式创建素材轨时传 true"),
  }),
};

const addTrack: TimelineEditDefinition = {
  name: "addTrack",
  label: "添加轨道",
  description: "新增一条指定类型的空轨道，返回 trackId。只创建轨道，不放入片段。",
  parameters: z.strictObject({ kind: z.enum(["video", "audio", "text", "effect"]) }),
};

const moveClip: TimelineEditDefinition = {
  name: "moveClip",
  label: "移动片段",
  description: "把片段移动到目标轨道的新起点；跨轨时校验轨道与资产类型兼容。落位由 mode 决定：auto（默认）在碰撞时按目标轨插入，把后推点之后的片段整体后移；fit 只放到空位，放不下则失败；free 投影到最近合法位置；overwrite 覆盖目标区间：被完全盖住的片段删除，压到头部/尾部的裁掉对应部分，横跨整个新区间的切成左右两段。轨道锁定时操作失败。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    targetTrackId: z.string().min(1).max(256),
    startTicks: timelineEditTicks("新起点"),
    mode: placementMode,
  }),
};

const updateClipTrim: TimelineEditDefinition = {
  name: "updateClipTrim",
  label: "改片段裁剪",
  description: "同时设置片段起点、源入点和源出点，时长按源窗口与片段速度重算（1 倍速时等于 trimOut - trimIn）。trimOut 不得越界到源时长之外。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    startTicks: timelineEditTicks("片段起点"),
    trimInTicks: timelineEditTicks("源入点"),
    trimOutTicks: timelineEditTicks("源出点"),
  }),
};

const updateClipTiming: TimelineEditDefinition = {
  name: "updateClipTiming",
  label: "改片段时间",
  description: "只修改片段起点或源入/出点中的一部分，省略的字段保持当前值。适合把片段整体前移后移、单边修剪。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    startTicks: timelineEditTicks("片段起点").optional(),
    trimInTicks: timelineEditTicks("源入点").optional(),
    trimOutTicks: timelineEditTicks("源出点").optional(),
  }).refine(value => value.startTicks !== undefined || value.trimInTicks !== undefined || value.trimOutTicks !== undefined, "至少提供一个时间字段"),
};

const updateClipSettings: TimelineEditDefinition = {
  name: "updateClipSettings",
  label: "改片段属性",
  description: "修改片段的名称、文字正文、启用状态、倒放、定格、音量、静态变换、转场、逐条字幕样式和字幕跟随。text 是字幕/文字正文真源，name 只作显示标签；transform/transition/textStyle 为整体替换；textStyle 只用于文字片段，未给出的字段回落到时间轴级字幕样式；传 null 移除对应字段。字幕可用 followsClipId 绑定一个视频/音频/图片片段，源片段移动、裁剪、切分时字幕起点同步到「源起点 + followOffsetTicks」，源片段删除时只解除绑定、不删除字幕。倒放/定格只对画面片段有效：文字片段拒绝，两者互斥，定格只允许 1 倍速。不处理关键帧或轨道音量。",
  parameters: z.strictObject({ clipId: z.string().min(1).max(256), settings: clipSettings }),
};

const trackDucking = z.strictObject({
  triggerTrackId: z.string().trim().min(1).max(256).describe("触发轨 id：该轨（对白/人声）出声时压低本轨音量；必须是音频轨或带原声的视频轨，不能是本轨"),
  amountDb: z.number().finite().min(-60).lt(0).optional().describe("期望压低量（dB），默认 -12；预览按它做近似包络"),
  thresholdDb: z.number().finite().min(-60).max(0).optional().describe("侧链阈值（dBFS），默认 -30；导出换算为线性幅度传给 sidechaincompress"),
  ratio: z.number().finite().min(1).max(20).optional().describe("压缩比，默认 4"),
  attackMs: z.number().finite().min(0).max(2000).optional().describe("启动时间（毫秒），默认 20"),
  releaseMs: z.number().finite().min(0).max(5000).optional().describe("释放时间（毫秒），默认 300"),
});
const audioLimiter = z.strictObject({
  ceilingDbfs: z.number().finite().min(-12).max(0).nullable().optional()
    .describe("峰值上限（dBFS），-12..0，缺省 -1；null 清除该字段"),
  releaseMs: z.number().int().min(0).max(1000).nullable().optional()
    .describe("释放时间（毫秒），0..1000，缺省 100；null 清除该字段"),
});

/** 音频总线：整体替换列表时的一条；id 非空唯一，volumeDb 与主音量同范围。 */
const audioBus = z.strictObject({
  id: z.string().trim().min(1).max(256).describe("总线 id，非空且在同一次写入里唯一；用 updateTrackSettings 的 busId 分配轨道"),
  name: z.string().trim().max(500).nullable().optional().describe("总线显示名；null 或空串表示不写名称"),
  volumeDb: z.number().finite().min(-60).max(12).nullable().optional()
    .describe("总线音量（dB），-60..12，0 表示不改变电平；null 清除"),
  limiter: audioLimiter.nullable().optional()
    .describe("总线限幅器：ceilingDbfs 峰值上限（dBFS）与 releaseMs 释放时间（毫秒）；null 清除"),
  muted: z.boolean().optional().describe("true 静音整条总线，该总线上的轨道都不出声"),
});

const updateTrackSettings: TimelineEditDefinition = {
  name: "updateTrackSettings",
  label: "改轨道属性",
  description: "设置轨道的名称、隐藏、静音、锁定、独奏、音量、不透明度、自动闪避、声像、限幅器或音频总线；不删除轨道，也不改变轨道顺序。锁定只阻止该轨片段写操作；Agent 可以加锁，但不能把用户已锁定的轨道解锁。独奏只作用于同类轨道：video 轨独奏后只显示独奏的视频轨（文字/效果轨不受影响），audio 轨独奏后只播放独奏的音频轨。自动闪避、声像、限幅器与音频总线只用于音频轨：声像 -1 最左、1 最右，限幅器按字段合并并夹取范围；ducking 与 limiter 整体传 null 清除。busId 引用 updateMasterAudio 的 buses 里已存在的总线 id，传 null 回到直接进入主总线。",
  parameters: z.strictObject({
    trackId: z.string().min(1).max(256),
    hidden: z.boolean().optional(),
    muted: z.boolean().optional(),
    locked: z.boolean().optional().describe("true 锁定轨道，锁定后该轨片段不能再增删改；Agent 不能把已锁定的轨道解锁"),
    solo: z.boolean().optional().describe("true 独奏：video 轨只显示独奏的视频轨，audio 轨只播放独奏的音频轨"),
    name: z.string().trim().max(500).nullable().optional().describe("轨道显示名；null 或空串移除名称"),
    volume: z.number().finite().min(0).optional().describe("轨道音量倍数，>=0"),
    opacity: z.number().finite().min(0).max(1).optional().describe("轨道不透明度 0..1"),
    ducking: trackDucking.nullable().optional().describe("自动闪避整体替换：触发轨出声时压低本轨音量；null 清除。只用于音频轨"),
    pan: z.number().finite().min(-1).max(1).nullable().optional()
      .describe("声像 -1（最左）..1（最右），缺省 0 居中；null 清除。只用于音频轨"),
    limiter: audioLimiter.nullable().optional()
      .describe("轨道限幅器：峰值上限 ceilingDbfs（dBFS）与释放时间 releaseMs（毫秒），按字段合并；null 清除。只用于音频轨"),
    busId: z.string().trim().min(1).max(256).nullable().optional()
      .describe("所属音频总线 id，必须是 updateMasterAudio 的 buses 里已存在的总线；null 取消分配、直接进入主总线。只用于音频轨"),
  }).refine(value => value.hidden !== undefined || value.muted !== undefined || value.locked !== undefined || value.solo !== undefined || value.name !== undefined || value.volume !== undefined || value.opacity !== undefined || value.ducking !== undefined || value.pan !== undefined || value.limiter !== undefined || value.busId !== undefined, "至少提供 hidden、muted、locked、solo、name、volume、opacity、ducking、pan、limiter 或 busId"),
};

const removeClip: TimelineEditDefinition = {
  name: "removeClip",
  label: "删除片段",
  description: "删除指定片段，保留空轨道以便继续使用。片段不存在时报错。",
  parameters: z.strictObject({ clipId: z.string().min(1).max(256) }),
};

const splitClipAt: TimelineEditDefinition = {
  name: "splitClipAt",
  label: "切分片段",
  description: "在 atTicks 处切分片段，切点必须严格位于片段内部且两侧至少保留一帧。返回左右两个片段 id。",
  parameters: z.strictObject({ clipId: z.string().min(1).max(256), atTicks: timelineEditTicks("切分点") }),
};

const relinkClipAsset: TimelineEditDefinition = {
  name: "relinkClipAsset",
  label: "重新链接资产",
  description: "把片段重新链接到新资产，保留位置与入点；新资产源时长较短时自动收缩出点。用于修复缺失素材。",
  parameters: z.strictObject({ clipId: z.string().min(1).max(256), assetRef: timelineEditAssetRef }),
};

const applySourceDuration: TimelineEditDefinition = {
  name: "applySourceDuration",
  label: "回填源时长",
  description: "探测到真实源时长后写回片段的 assetRef.sourceDuration，并在必要时收缩越界的出点。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    sourceTicks: z.number().int().positive().describe("探测到的真实源时长（tick）"),
    untrimmedTrimOutTicks: z.number().int().positive().optional().describe("拖入时的默认出点；用户尚未调整入出点时用于延长到完整源时长"),
  }),
};

const createPlaceholderClip: TimelineEditDefinition = {
  name: "createPlaceholderClip",
  label: "新建文字占位",
  description: "在指定起点创建约 3 秒的文字占位片段，供没有画布资产选择时使用。",
  parameters: z.strictObject({ startTicks: timelineEditTicks("占位文字片段的起点") }),
};

const renameTrack: TimelineEditDefinition = {
  name: "renameTrack",
  label: "重命名轨道",
  description: "修改轨道显示名；null 或空串移除名称。锁定轨也允许改名；不改轨道顺序与片段。",
  parameters: z.strictObject({
    trackId: z.string().min(1).max(256),
    name: z.string().trim().max(500).nullable().describe("轨道显示名；null 或空串移除名称"),
  }),
};

const removeTrack: TimelineEditDefinition = {
  name: "removeTrack",
  label: "删除轨道",
  description: "删除指定轨道及其全部片段，返回被删除的片段 id。锁定轨拒绝删除；删除后若没有轨道仍允许，界面显示空时间轴。",
  parameters: z.strictObject({ trackId: z.string().min(1).max(256) }).strict(),
};

const moveTrack: TimelineEditDefinition = {
  name: "moveTrack",
  label: "调整轨道顺序",
  description: "在轨道列表内移动轨道（toIndex 绝对序号或 delta 相对步数，二选一），片段与轨道身份不变；锁定轨拒绝移动。",
  parameters: z.strictObject({
    trackId: z.string().min(1).max(256),
    toIndex: z.number().int().min(0).optional().describe("目标序号（0 开始，超出会夹到末尾）"),
    delta: z.number().int().optional().describe("相对移动步数；与 toIndex 二选一"),
  }).refine(value => (value.toIndex === undefined) !== (value.delta === undefined), "toIndex 与 delta 必须且只能提供一个"),
};

const insertKeyframe: TimelineEditDefinition = {
  name: "insertKeyframe",
  label: "插入关键帧",
  description: "在片段局部时间插入/替换某属性的关键帧，可指定该帧到下一帧的缓动。用于位置、缩放、旋转、不透明度、音量动画；关键帧时间必须在片段内，锁定轨拒绝。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    property: animationProperty,
    atTicks: timelineEditTicks("关键帧相对片段起点的局部时间"),
    value: z.number().finite().describe("关键帧数值；position 为 0..1 归一化坐标，opacity 0..1，volume >=0"),
    easing: timelineEasing.optional().describe("该关键帧到下一帧的缓动；省略保持/默认 linear"),
  }),
};

const updateKeyframe: TimelineEditDefinition = {
  name: "updateKeyframe",
  label: "修改关键帧",
  description: "修改已有关键帧的值、缓动或时间。移动时间后关键帧按时间重排；目标时间已有其他关键帧时拒绝，需先删除或换时间。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    property: animationProperty,
    atTicks: timelineEditTicks("要修改的关键帧局部时间"),
    value: z.number().finite().optional(),
    easing: timelineEasing.optional(),
    timeTicks: timelineEditTicks("新局部时间（移动关键帧）").optional(),
  }).refine(value => value.value !== undefined || value.easing !== undefined || value.timeTicks !== undefined, "至少提供 value、easing 或 timeTicks"),
};

const removeKeyframe: TimelineEditDefinition = {
  name: "removeKeyframe",
  label: "删除关键帧",
  description: "删除指定关键帧；该属性最后一条关键帧删除后会移除整条动画曲线。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    property: animationProperty,
    atTicks: timelineEditTicks("要删除的关键帧局部时间"),
  }),
};

const splitTextClip: TimelineEditDefinition = {
  name: "splitTextClip",
  label: "拆分文字片段",
  description: "在 atTicks 处把文字/字幕片段拆成左右两段，保留正文与时间轴字幕样式；按帧吸附且两侧至少一帧。",
  parameters: z.strictObject({ clipId: z.string().min(1).max(256), atTicks: timelineEditTicks("切分点") }),
};

const mergeTextClips: TimelineEditDefinition = {
  name: "mergeTextClips",
  label: "合并文字片段",
  description: "合并同一文字轨上严格相邻的两段字幕：起点取左段、时长覆盖两段、正文以换行连接；跨轨、有空隙/重叠或锁定轨都拒绝，返回 warnings。",
  parameters: z.strictObject({
    leftClipId: z.string().min(1).max(256),
    rightClipId: z.string().min(1).max(256),
  }),
};

const updateClipSpeed: TimelineEditDefinition = {
  name: "updateClipSpeed",
  label: "改片段速度",
  description: "设置片段播放速度（0.1–10 倍，1 为原速）。源入点/出点不变，时间轴时长按 round((trimOut - trimIn) / speed) 重算；关键帧、淡入淡出与音量仍按时间轴局部时间生效。文字/字幕片段不支持变速，定格片段只能保持 1 倍速；放慢后会与后续片段重叠时拒绝，请先移开或缩短后一段。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    speed: z.number().finite().min(0.1).max(10).describe("播放速度倍数：0.5 为半速，2 为两倍速；1 恢复原速"),
  }),
};

/** 效果参数取值；具体 key、类型与范围由效果定义决定，执行层会补默认值并夹取数值范围。 */
const effectParams = z.record(z.string().min(1).max(64), z.union([z.number().finite(), z.string().max(256), z.boolean()]));

const addClipEffect: TimelineEditDefinition = {
  name: "addClipEffect",
  label: "添加片段效果",
  description: "给视频轨上的视频/图片片段添加一个视觉效果，返回新实例 id。只传要覆盖的参数，未给出的参数使用效果默认值，越界数值夹取、未知参数忽略；每个片段最多 8 个效果。效果 id 与参数结构见效果目录，文字/音频轨与文字/音频片段不支持效果。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    effectId: z.string().min(1).max(64).describe("效果 id，例如 brightness、blur、mirror；完整列表见效果目录"),
    params: effectParams.optional().describe("效果参数；省略时全部使用默认值，只传要改的 key 即可"),
  }),
};

const moveClipEffect: TimelineEditDefinition = {
  name: "moveClipEffect",
  label: "调整效果顺序",
  description: "把片段上的效果实例移动到指定序号（0 表示最先应用），用于调整效果叠加顺序；负数会被拒绝，超过效果数量的序号夹到末尾。实例不存在时报错。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    effectInstanceId: z.string().min(1).max(256).describe("效果实例 id，即 clip.effects[].id"),
    toIndex: z.number().int().min(0).describe("目标序号，0 为最先应用的渲染顺序"),
  }),
};

const updateClipEffect: TimelineEditDefinition = {
  name: "updateClipEffect",
  label: "修改片段效果",
  description: "修改片段上某个效果实例的启用状态或参数，返回实例 id。params 是局部覆盖：只传要改的 key，其余保持当前值。实例不存在时报错。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    effectInstanceId: z.string().min(1).max(256).describe("效果实例 id，即 clip.effects[].id；来自 getTimeline 或添加命令的返回"),
    enabled: z.boolean().optional().describe("false 保留参数但不参与预览与导出"),
    params: effectParams.optional().describe("局部覆盖效果参数；只传要改的 key，其余保持当前值"),
  }).refine(value => value.enabled !== undefined || value.params !== undefined, "至少提供 enabled 或 params"),
};

const removeClipEffect: TimelineEditDefinition = {
  name: "removeClipEffect",
  label: "移除片段效果",
  description: "从片段上删除一个效果实例；实例不存在时报错。删除后片段没有效果时整个 effects 字段被移除。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    effectInstanceId: z.string().min(1).max(256).describe("效果实例 id，即 clip.effects[].id"),
  }),
};

const updateMasterAudio: TimelineEditDefinition = {
  name: "updateMasterAudio",
  label: "调整主音频与总线",
  description: "设置主音频总线的主音量（dB）、总线限幅器、交付响度目标，或整体替换音频总线列表；传 null 清除对应字段，主音量/限幅/响度目标都清空后移除 masterAudio 字段。缺省时导出电平与旧工程一致。主音量按 dB 换算线性增益，限幅器按字段合并并夹取范围。音频总线用于把若干音频轨汇总后再进主总线：buses 整体替换，传 null 或空数组清除全部总线；删除总线会同时清除轨道上的总线分配（改为直接进入主总线）。",
  parameters: z.strictObject({
    volume: z.number().finite().min(-60).max(12).nullable().optional()
      .describe("主音量（dB），-60..12，0 表示不改变电平；null 清除"),
    limiter: audioLimiter.nullable().optional()
      .describe("主总线限幅器：ceilingDbfs 峰值上限（dBFS，-12..0）与 releaseMs 释放时间（毫秒，0..1000），按字段合并；null 清除"),
    loudnessTargetLufs: z.number().finite().min(-40).max(0).nullable().optional()
      .describe("交付响度目标（LUFS），-40..0；null 清除"),
    buses: z.array(audioBus).nullable().optional()
      .describe("音频总线列表（整体替换）；null 或空数组清除全部总线并把轨道改回直接混音。每条总线含 id/name/volumeDb/limiter/muted"),
  }).refine(value => value.volume !== undefined || value.limiter !== undefined || value.loudnessTargetLufs !== undefined || value.buses !== undefined, "至少提供 volume、limiter、loudnessTargetLufs 或 buses 之一"),
};

const addMasterEffect: TimelineEditDefinition = {
  name: "addMasterEffect",
  label: "添加主效果",
  description: "把画面效果加到主效果总线：作用于最终合成画面的整幅叠加，没有轨道级语义，返回新实例 id。最多 4 个；只接受画面效果，音频效果请改加到对应片段的声音上。只传要覆盖的参数，未给出的参数使用效果默认值，越界数值夹取、未知参数忽略。",
  parameters: z.strictObject({
    effectId: z.string().min(1).max(64).describe("画面效果 id，例如 brightness、vignette、scanlines；完整列表见效果目录"),
    params: effectParams.optional().describe("效果参数；省略时全部使用默认值，只传要改的 key 即可"),
  }),
};

const updateMasterEffect: TimelineEditDefinition = {
  name: "updateMasterEffect",
  label: "修改主效果",
  description: "修改主效果总线上某个效果实例的启用状态或参数；params 是局部覆盖，只传要改的 key，其余保持当前值。实例不存在时报错。",
  parameters: z.strictObject({
    masterEffectId: z.string().min(1).max(256).describe("主效果实例 id，即 timeline.masterEffects[].id"),
    enabled: z.boolean().optional().describe("false 保留参数但不参与预览与导出"),
    params: effectParams.optional().describe("局部覆盖效果参数；只传要改的 key，其余保持当前值"),
  }).refine(value => value.enabled !== undefined || value.params !== undefined, "至少提供 enabled 或 params"),
};

const removeMasterEffect: TimelineEditDefinition = {
  name: "removeMasterEffect",
  label: "移除主效果",
  description: "从主效果总线删除一个效果实例；实例不存在时报错。删除最后一个主效果后整个 masterEffects 字段被移除。",
  parameters: z.strictObject({
    masterEffectId: z.string().min(1).max(256).describe("主效果实例 id，即 timeline.masterEffects[].id"),
  }),
};

/** 标记颜色：十六进制 #rrggbb；执行层统一存小写，省略时界面用默认色。 */
const markerColor = z.string().trim().regex(markerColorPattern, "颜色必须是 #rrggbb 十六进制格式（例如 #f59e0b）")
  .describe("十六进制颜色 #rrggbb（例如 #f59e0b）；大写会统一为小写，省略时界面用默认色");

const addMarker: TimelineEditDefinition = {
  name: "addMarker",
  label: "添加标记",
  description: "在 atTicks 处添加标记，返回 markerId。标记只用于定位与协作标注，不参与预览合成与 FFmpeg 导出；同一位置可以有多个标记，读取时按时间升序、同一位置按 id 排列。",
  parameters: z.strictObject({
    atTicks: timelineEditTicks("标记位置"),
    label: z.string().trim().max(maxMarkerLabelLength).optional().describe("标记说明，最多 200 字；省略表示只有位置"),
    color: markerColor.optional(),
  }),
};

const updateMarker: TimelineEditDefinition = {
  name: "updateMarker",
  label: "修改标记",
  description: "修改标记的位置、说明或颜色，省略的字段保持当前值；至少提供一个字段。移动后时间轴按位置重新排序。",
  parameters: z.strictObject({
    markerId: z.string().min(1).max(256).describe("标记 id，来自 getTimeline 或 addMarker 的返回"),
    atTicks: timelineEditTicks("新的标记位置").optional(),
    label: z.string().trim().max(maxMarkerLabelLength).nullable().optional().describe("标记说明；null 或空串移除说明"),
    color: markerColor.nullable().optional().describe("十六进制颜色 #rrggbb；null 移除并回到默认色"),
  }).refine(value => value.atTicks !== undefined || value.label !== undefined || value.color !== undefined, "至少提供 atTicks、label 或 color 之一"),
};

const removeMarker: TimelineEditDefinition = {
  name: "removeMarker",
  label: "删除标记",
  description: "删除指定标记；标记不存在时报错。删除最后一个标记后时间轴不再保留 markers 字段。",
  parameters: z.strictObject({
    markerId: z.string().min(1).max(256).describe("标记 id，来自 getTimeline"),
  }),
};

const seamKind = z.enum(["crossDissolve", "wipe", "slide"])
  .describe("crossDissolve 叠化；wipe 按 direction 揭开；slide 按 direction 滑移");
const seamDirection = z.enum(["left", "right", "up", "down"]);
const seamAlignment = z.enum(["center", "start", "end"])
  .describe("窗口相对接缝的位置：center 居中（默认）、start 从接缝开始、end 到接缝结束");

const addSeamTransition: TimelineEditDefinition = {
  name: "addSeamTransition",
  label: "添加接缝转场",
  description: "在同一条视频轨上严格相邻的两个视频/图片片段之间添加 A/B 接缝转场，返回 seamTransitionId。转场不改片段时长，只在接缝窗口内让左右片段同时出画：center 居中、start 从接缝开始、end 到接缝结束。wipe/slide 必须给 direction。left 需要源尾部余量、right 需要源头部余量；sourceDuration 未知时允许保存，但导出会按无转场处理并给出警告。每个接缝只能有一条，同一片段的相邻接缝窗口不能重叠。",
  parameters: z.strictObject({
    leftClipId: z.string().min(1).max(256).describe("接缝左侧片段 id"),
    rightClipId: z.string().min(1).max(256).describe("接缝右侧片段 id；必须与左片段同轨且严格相邻"),
    kind: seamKind,
    durationTicks: z.number().int().positive().describe("转场窗口时长（tick），不得超过两侧片段时长"),
    alignment: seamAlignment.optional(),
    direction: seamDirection.optional().describe("wipe 的揭开起始边、slide 的运动方向；wipe/slide 必填"),
    easing: timelineEasing.optional(),
  }),
};

const updateSeamTransition: TimelineEditDefinition = {
  name: "updateSeamTransition",
  label: "修改接缝转场",
  description: "修改接缝转场的类型、时长、窗口对齐、方向或缓动，省略的字段保持当前值；也可以把 leftClipId/rightClipId 改到另一条合法接缝上。修改后仍校验同轨相邻、时长与源余量。",
  parameters: z.strictObject({
    seamTransitionId: z.string().min(1).max(256).describe("接缝转场 id，来自 getTimeline 或 addSeamTransition 的返回"),
    leftClipId: z.string().min(1).max(256).optional(),
    rightClipId: z.string().min(1).max(256).optional(),
    kind: seamKind.optional(),
    durationTicks: z.number().int().positive().optional(),
    alignment: seamAlignment.optional(),
    direction: seamDirection.optional(),
    easing: timelineEasing.optional(),
  }).refine(value => Object.keys(value).length > 1, "至少提供 seamTransitionId 之外的一个要修改的字段"),
};

const removeSeamTransition: TimelineEditDefinition = {
  name: "removeSeamTransition",
  label: "删除接缝转场",
  description: "删除指定接缝转场；接缝转场不存在时报错。删除最后一个接缝转场后时间轴不再保留 seamTransitions 字段。片段自身的时间与时长不受影响。",
  parameters: z.strictObject({
    seamTransitionId: z.string().min(1).max(256).describe("接缝转场 id，来自 getTimeline"),
  }),
};

const timeMapPoint = z.strictObject({
  atTicks: z.number().int().min(0).describe("相对片段起点的时间轴 tick；首点必须为 0、严格递增，末点即新的片段时长"),
  sourceTicks: z.number().int().min(0).describe("对应源窗口内的源 tick；首点必须等于 trimIn、严格递增，末点必须等于 trimOut"),
});

const updateClipTimeMap: TimelineEditDefinition = {
  name: "updateClipTimeMap",
  label: "改速度曲线",
  description: "设置或清除片段的变速曲线（时间映射）：控制点按时间轴局部 tick 分段线性映射到源窗口 tick，首末控制点同时定义源入点/出点与新的片段时长。末点 atTicks 决定新时长，起点保持不变；与同轨后续片段重叠时直接报错，不移动其他片段。与恒定速度、倒放、定格互斥，只支持视频、音频或嵌套序列片段；文字/图片片段拒绝。传 null 清除曲线并恢复 1 倍速与源窗口时长。",
  parameters: z.strictObject({
    clipId: z.string().min(1).max(256),
    points: z.array(timeMapPoint).min(2).nullable()
      .describe("速度曲线控制点，至少 2 个、按 atTicks 严格递增；首点 atTicks=0 且 sourceTicks=trimIn，末点 sourceTicks=trimOut。null 清除曲线并恢复 1 倍速"),
  }),
};

const multicamAngle = z.strictObject({
  clipId: z.string().min(1).max(256).describe("角度片段 id：必须是视频轨上的视频或图片片段，同一片段不能出现在多个多机位组"),
  label: z.string().trim().max(200).optional().describe("角度标签，例如「主机位」「侧面」"),
});

const addMulticamGroup: TimelineEditDefinition = {
  name: "addMulticamGroup",
  label: "创建多机位组",
  description: "把同一时段的多条视频轨片段组成多机位组，返回 groupId。组内至少 2 个角度，同一片段不能跨组重复引用；角度片段通常同起点、同时长（相差超过 1 帧时校验只给 warning）。",
  parameters: z.strictObject({
    name: z.string().trim().max(500).optional().describe("组名称，例如「访谈双机位」"),
    angles: z.array(multicamAngle).min(2).describe("机位角度列表，按界面显示顺序排列；切换点 angleIndex 对应这里的下标"),
  }),
};

const updateMulticamGroup: TimelineEditDefinition = {
  name: "updateMulticamGroup",
  label: "修改多机位组",
  description: "修改多机位组的名称或角度列表（整体替换），省略的字段保持当前值；角度减少时越界的切换点自动夹到最后一个角度。已有切换点仍需满足首个点等于组起点，否则整条命令失败。",
  parameters: z.strictObject({
    groupId: z.string().min(1).max(256),
    name: z.string().trim().max(500).nullable().optional().describe("组名称；null 或空串移除"),
    angles: z.array(multicamAngle).min(2).optional().describe("新的角度列表（整体替换），至少 2 个"),
  }).refine(value => value.name !== undefined || value.angles !== undefined, "至少提供 name 或 angles"),
};

const removeMulticamGroup: TimelineEditDefinition = {
  name: "removeMulticamGroup",
  label: "删除多机位组",
  description: "删除多机位组及其切换点；角度引用的片段本身保留在时间轴上。组不存在时报错。",
  parameters: z.strictObject({ groupId: z.string().min(1).max(256).describe("多机位组 id，来自 getTimeline 或 addMulticamGroup 的返回") }),
};

const setMulticamSwitches: TimelineEditDefinition = {
  name: "setMulticamSwitches",
  label: "设置多机位切换",
  description: "整体替换多机位组的切换点：从 atTicks 起显示指定角度，直到下一个切换点或组结束。首个切换点必须等于组起点，atTicks 严格升序且落在组覆盖范围内，angleIndex 取自组内角度顺序（缺省 0）。传空数组清除切换点，回到默认显示第一个角度。",
  parameters: z.strictObject({
    groupId: z.string().min(1).max(256),
    switches: z.array(z.strictObject({
      atTicks: timelineEditTicks("切换位置"),
      angleIndex: z.number().int().min(0).optional().describe("目标角度序号（0 开始，对应组内 angles 顺序），缺省 0"),
    })).describe("切换点列表，按时间升序；空数组表示清除切换"),
  }),
};

// ACT: 用 Record 兜住白名单，新增命令忘记登记参数 schema 时在 typecheck 阶段失败，而不是等运行期整批拒绝。
const timelineEditRegistry = {
  insertClip, addTrack, moveClip, updateClipTrim, updateClipTiming, updateClipSettings,
  updateTrackSettings, updateMasterAudio, removeClip, splitClipAt, relinkClipAsset, applySourceDuration, createPlaceholderClip,
  renameTrack, removeTrack, moveTrack, insertKeyframe, updateKeyframe, removeKeyframe, splitTextClip, mergeTextClips,
  updateClipSpeed, addClipEffect, updateClipEffect, moveClipEffect, removeClipEffect,
  addMasterEffect, updateMasterEffect, removeMasterEffect,
  addMarker, updateMarker, removeMarker,
  addSeamTransition, updateSeamTransition, removeSeamTransition,
  updateClipTimeMap, addMulticamGroup, updateMulticamGroup, removeMulticamGroup, setMulticamSwitches,
} satisfies Record<TimelinePureEditName, TimelineEditDefinition>;

/** 全部纯编辑命令定义，顺序与 timelinePureEditNames 一致（即 Agent 工具与目录的展示顺序）。 */
export function timelineEditCatalog(): readonly TimelineEditDefinition[] {
  return timelinePureEditNames.map(name => timelineEditRegistry[name]);
}

/** 按命令名查询纯编辑定义；非纯编辑命令返回 undefined。 */
export function timelineEditEntry(name: string): TimelineEditDefinition | undefined {
  return (timelinePureEditNames as readonly string[]).includes(name)
    ? timelineEditRegistry[name as TimelinePureEditName]
    : undefined;
}
