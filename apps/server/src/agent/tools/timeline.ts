import { z } from "zod";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { hasPendingAgentInput, type AgentRunControl } from "@/agent/runtime/control";
import type { TimelineContext } from "@easyvideogen/tools-scaffold/runtime";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";
import { deliveryContractSchema } from "@/utils/media/deliveryCheck";

const ticks = (label: string) => z.number().int().min(0).describe(`${label}，单位为时间轴 tick；用 getTimeline 返回的 timebase 换算秒数`);
const assetRef = z.strictObject({
  assetId: z.string().trim().min(1).max(4096).describe("资产 id；可直接复用 getTimeline 中已有片段的 assetRef.assetId"),
  kind: z.enum(["video", "audio", "image", "text"]).describe("资产原生类型"),
  canvasPath: z.string().min(1).max(4096).optional().describe("资产来源画布的工作区相对路径"),
  nodeId: z.string().min(1).max(256).optional().describe("产出该资产的画布节点 id"),
  shotId: z.string().trim().min(1).max(128).optional().describe("该资产所属的稳定镜头 id"),
  path: z.string().min(1).max(4096).optional().describe("资产文件的工作区相对路径，例如 assets/<id>/video.mp4"),
  mimeType: z.string().min(1).max(256).optional(),
  sourceDurationTicks: z.number().int().positive().optional().describe("源媒体总时长（tick）；已知时用于校验 trimOut 不越界"),
  requestedDurationSeconds: z.number().finite().positive().max(14400).optional()
    .describe("已授权的请求时长（秒），只记录授权，不用它截断产物；默认按真实源时长插轴。未知时不要填"),
});
const point = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
const transform = z.strictObject({
  position: point.optional().describe("中心点，0..1 归一化坐标"),
  scale: point.optional().describe("相对原始尺寸的缩放倍数"),
  rotation: z.number().finite().optional().describe("顺时针旋转角度（度）"),
  opacity: z.number().min(0).max(1).optional(),
  anchor: point.optional().describe("变换锚点，0..1"),
});
const transition = z.strictObject({
  kind: z.enum(["fade", "dipToBlack"]).describe("仅支持淡入淡出与淡入黑场；其他转场暂不支持"),
  durationTicks: z.number().int().positive().describe("转场时长（tick），不得超过片段时长"),
  easing: z.enum(["linear", "easeIn", "easeOut", "easeInOut", "step"]).optional(),
  direction: z.enum(["left", "right", "up", "down"]).optional(),
});
const clipSettings = z.strictObject({
  name: z.string().max(500).nullable().optional().describe("片段显示名；null 或空字符串表示移除"),
  enabled: z.boolean().optional().describe("false 时保留数据但不参与播放和导出"),
  volume: z.number().min(0).finite().nullable().optional().describe("片段音量倍数；null 恢复默认 1"),
  transform: transform.nullable().optional().describe("静态变换整体替换；null 移除"),
  transition: transition.nullable().optional().describe("入场/转场整体替换；null 移除"),
}).refine(value => Object.keys(value).length > 0, "至少提供一个要修改的字段");

const getTimeline = z.strictObject({});
const insertClip = z.strictObject({
  targetTrackId: z.string().min(1).max(256).optional().describe("指定轨道；省略时自动选择空闲的同类型轨道，全部占用则新建"),
  trackKind: z.enum(["video", "audio", "text", "effect"]),
  assetRef,
  name: z.string().trim().min(1).max(500).optional(),
  startTicks: ticks("片段起点"),
  durationTicks: z.number().int().positive().describe("时间轴上的片段时长（tick），必须大于 0"),
  trimInTicks: z.number().int().min(0).optional().describe("源媒体入点（tick），默认 0"),
});
const addTrack = z.strictObject({ kind: z.enum(["video", "audio", "text", "effect"]) });
const moveClip = z.strictObject({
  clipId: z.string().min(1).max(256),
  targetTrackId: z.string().min(1).max(256),
  startTicks: ticks("新起点"),
});
const updateClipTrim = z.strictObject({
  clipId: z.string().min(1).max(256),
  startTicks: ticks("片段起点"),
  trimInTicks: ticks("源入点"),
  trimOutTicks: ticks("源出点"),
});
const updateClipTiming = z.strictObject({
  clipId: z.string().min(1).max(256),
  startTicks: ticks("片段起点").optional(),
  trimInTicks: ticks("源入点").optional(),
  trimOutTicks: ticks("源出点").optional(),
}).refine(value => value.startTicks !== undefined || value.trimInTicks !== undefined || value.trimOutTicks !== undefined, "至少提供一个时间字段");
const updateClipSettings = z.strictObject({ clipId: z.string().min(1).max(256), settings: clipSettings });
const updateTrackSettings = z.strictObject({
  trackId: z.string().min(1).max(256),
  hidden: z.boolean().optional(),
  muted: z.boolean().optional(),
}).refine(value => value.hidden !== undefined || value.muted !== undefined, "至少提供 hidden 或 muted");
const removeClip = z.strictObject({ clipId: z.string().min(1).max(256) });
const splitClipAt = z.strictObject({ clipId: z.string().min(1).max(256), atTicks: ticks("切分点") });
const relinkClipAsset = z.strictObject({ clipId: z.string().min(1).max(256), assetRef });
const applySourceDuration = z.strictObject({
  clipId: z.string().min(1).max(256),
  sourceTicks: z.number().int().positive().describe("探测到的真实源时长（tick）"),
  untrimmedTrimOutTicks: z.number().int().positive().optional().describe("拖入时的默认出点；用户尚未调整入出点时用于延长到完整源时长"),
});
const createPlaceholderClip = z.strictObject({ startTicks: ticks("占位文字片段的起点") });
const exportTimeline = z.strictObject({
  contract: deliveryContractSchema.describe("本片交付合同，必须显式提交：shots=用户确认的镜头清单（允许空数组）；sound 完整声明 mode 与配音/音效/音乐媒体路径；subtitles 必须为布尔值。省略合同不得从 Agent 导出"),
  targetRatio: z.string().trim().regex(/^\d{1,3}:\d{1,3}$/).refine(value => {
    const [width, height] = value.split(":").map(Number);
    return width > 0 && height > 0;
  }, "targetRatio 的两边都必须大于 0，例如 16:9").optional().describe("成片目标画幅，例如 16:9 或 9:16，两边必须为正整数。无人值守必须显式提交合法比例，不会从画布或源媒体推断"),
  allowTextUnavailable: z.boolean().optional().describe("仅在用户明确选择“移除无法渲染的文字并导出”时传 true；默认缺省，文字不可渲染会直接失败"),
});

const operations = [
  {
    name: "getTimeline", label: "读取时间轴", parameters: getTimeline,
    description: "读取当前工作区磁盘时间轴快照：状态、校验问题、timebase、fps、总时长、全部轨道和片段。所有写操作先用本工具取得 clipId/trackId 和 tick 单位，再执行。",
  },
  {
    name: "insertClip", label: "插入片段", parameters: insertClip,
    description: "把画布或工作区资产插入时间轴，经由 insertClip 纯函数校验轨道兼容性与区间重叠。省略 targetTrackId 时自动选择空闲同类型轨，全部占用则新建同类型轨道。返回轨道 id 与片段 id。",
  },
  {
    name: "addTrack", label: "添加轨道", parameters: addTrack,
    description: "新增一条指定类型的空轨道，返回 trackId。只创建轨道，不放入片段。",
  },
  {
    name: "moveClip", label: "移动片段", parameters: moveClip,
    description: "把片段移动到目标轨道的新起点；跨轨时校验轨道与资产类型兼容。区间冲突或轨道锁定时操作失败。",
  },
  {
    name: "updateClipTrim", label: "改片段裁剪", parameters: updateClipTrim,
    description: "同时设置片段起点、源入点和源出点，时长自动等于 trimOut - trimIn。trimOut 不得越界到源时长之外。",
  },
  {
    name: "updateClipTiming", label: "改片段时间", parameters: updateClipTiming,
    description: "只修改片段起点或源入/出点中的一部分，省略的字段保持当前值。适合把片段整体前移后移、单边修剪。",
  },
  {
    name: "updateClipSettings", label: "改片段属性", parameters: updateClipSettings,
    description: "修改片段的名称、启用状态、音量、静态变换和转场。transform/transition 为整体替换；传 null 移除对应字段。不处理关键帧或轨道音量。",
  },
  {
    name: "updateTrackSettings", label: "改轨道属性", parameters: updateTrackSettings,
    description: "设置轨道的隐藏或静音状态；不改轨道音量、不删除轨道。",
  },
  {
    name: "removeClip", label: "删除片段", parameters: removeClip,
    description: "删除指定片段，保留空轨道以便继续使用。片段不存在时报错。",
  },
  {
    name: "splitClipAt", label: "切分片段", parameters: splitClipAt,
    description: "在 atTicks 处切分片段，切点必须严格位于片段内部且两侧至少保留一帧。返回左右两个片段 id。",
  },
  {
    name: "relinkClipAsset", label: "重新链接资产", parameters: relinkClipAsset,
    description: "把片段重新链接到新资产，保留位置与入点；新资产源时长较短时自动收缩出点。用于修复缺失素材。",
  },
  {
    name: "applySourceDuration", label: "回填源时长", parameters: applySourceDuration,
    description: "探测到真实源时长后写回片段的 assetRef.sourceDuration，并在必要时收缩越界的出点。",
  },
  {
    name: "createPlaceholderClip", label: "新建文字占位", parameters: createPlaceholderClip,
    description: "在指定起点创建约 3 秒的文字占位片段，供没有画布资产选择时使用。",
  },
  {
    name: "exportTimeline", label: "导出成片", parameters: exportTimeline,
    description: "直接读取工作区磁盘时间轴并合成导出 MP4，最终导出计划生成后执行一次交付核验。必须显式提交 targetRatio（成片目标画幅，无人值守强制）；必须显式提交 contract：shots 是用户确认的镜头清单（允许空数组）；sound 完整声明 mode 与配音/音效/音乐媒体路径，mode=none 会拒绝可听音频并要求成片无音频流，mode=post 逐项核对每类媒体进入最终混音，mode=native 必须存在可听的原生音频输入，并拒绝任何可听的后期音频输入；subtitles 必须显式布尔值，按最终实际渲染的文字检查，allowTextUnavailable 与 subtitles=true 不能同时成立。缺镜头、缺指定音频或缺字幕直接报错，不生成凭证文件。手动旧项目导出保留原兼容路径。产物写入 assets/timeline/ 并注册素材库；缺素材或文字滤镜不可用时直接报错，不会静默跳过片段。遇到 TIMELINE_TEXT_UNAVAILABLE 时先询问用户；只有用户明确选择移除文字后，才带 allowTextUnavailable:true 重试。导出成功不等于视觉验收，仍需抽帧核对人物、动作、字幕与产品。",
  },
] as const;

export function createTimelineTools(cwd: string, timeline?: TimelineContext, control?: AgentRunControl): ToolDefinition[] {
  return operations.map(operation => ({
    name: operation.name,
    label: operation.label,
    description: operation.description,
    promptSnippet: "使用时间轴工具读取和编辑当前画布的时间轴，不要直接改写磁盘上的 timeline/canvases.json。",
    promptGuidelines: [
      "执行前先用 getTimeline 读取 timebase、轨道和片段；所有时间参数使用 tick，秒数乘以 timebase。",
      "读取时间轴和导出直接使用工作区磁盘快照，不依赖时间轴面板状态；编辑工具需要时间轴面板打开才能落盘，面板未打开时报告具体限制并请用户打开时间轴，不要直接写 JSON。",
      "所有工具都经过时间轴契约校验；失败时根据错误修正参数后重试，不要绕过校验直接写 JSON。",
      "用户要求导出时先完成编辑并确认片段无误，再调用 exportTimeline；缺素材会报错，需要先 relinkClipAsset 或补充资产。",
      "exportTimeline 必须显式提交 targetRatio（用户确认的成片画幅，例如 16:9）；contract 也必须显式提交，不能省略；镜头按 shotId 覆盖，声音按实际媒体路径逐项进入可听音频轨，字幕按真实文字片段检查。缺失镜头先补生成，不能靠删减、合并或改口述消除。",
      "交付合同通过只代表结构与真实片段完整，不等于视觉验收；导出后仍要按实际视频抽帧核对人物、动作、字幕和产品，没有抽帧证据时写“未核验”。",
    ],
    parameters: z.toJSONSchema(operation.parameters, { io: "input", target: "draft-07" }),
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const args = operation.parameters.parse(params);
      if (operation.name === "getTimeline") {
        signal?.throwIfAborted();
        if (!timeline?.canvasPath) throw new Error("无法确定当前画布的时间轴；请先打开时间轴面板后重试，不能读取旧项目级快照");
        const snapshot = await readTimelineSnapshot(cwd, timeline.canvasPath);
        const { timeline: snapshotTimeline, status, issues } = snapshot;
        const result = {
          id: snapshotTimeline.id,
          name: snapshotTimeline.name,
          status,
          issues,
          timebase: snapshotTimeline.timebase,
          fps: snapshotTimeline.fps,
          durationTicks: snapshotTimeline.duration?.ticks ?? 0,
          tracks: snapshotTimeline.tracks,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "exportTimeline") {
        if (hasPendingAgentInput(control)) throw Object.assign(new Error("检测到尚未处理的最新用户输入；本次导出没有执行。请先读取并评估新输入，确认成片要求后再重新导出。"), { code: "AGENT_NEW_INPUT_PENDING" });
        if (!timeline?.canvasPath) throw new Error("无法确定当前画布的时间轴；请先打开时间轴面板后重新导出，不能回退到旧项目级快照");
        // ACT: 无人值守必须显式提交目标画幅；不能先导出再靠推断补证，否则真实成片与“已证明比例”之间没有可追溯契约。
        if (control?.unattended === true && !("targetRatio" in args && typeof (args as { targetRatio?: unknown }).targetRatio === "string" && (args as { targetRatio: string }).targetRatio.trim())) {
          throw Object.assign(new Error("无人值守导出必须显式提交 targetRatio（例如 16:9）；本次没有导出，也没有重新付费生成。请按用户确认的画幅重新调用 exportTimeline。"), { code: "AGENT_UNATTENDED_TARGET_RATIO_MISSING" });
        }
        // ACT: 无人值守不得为了过检移除文字/字幕；这是有损降级，必须保留真实原因并以未完成结束。
        if (control?.unattended === true && (args as { allowTextUnavailable?: boolean }).allowTextUnavailable) {
          throw Object.assign(new Error("无人值守不允许移除文字或字幕后导出；请先补齐可渲染字幕，或结束为无人值守未完成。"), { code: "AGENT_UNATTENDED_INCOMPLETE" });
        }
        const { exportTimelineFromAgent } = await import("@/routes/ffmpeg/execute");
        const result = await exportTimelineFromAgent(cwd, signal, {
          allowTextUnavailable: (args as { allowTextUnavailable?: boolean }).allowTextUnavailable,
          canvasPath: timeline.canvasPath,
          targetRatio: (args as { targetRatio?: string }).targetRatio,
          delivery: (args as { contract: z.output<typeof deliveryContractSchema> }).contract,
          agentExport: true,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      // ACT: 编辑必须经前端时间轴面板落盘；面板未打开时给出可执行提示，不退回直接写 JSON。
      if (!timeline) throw new Error("时间轴面板未打开，无法修改时间轴；请让用户打开时间轴面板后重试，读取快照请用 getTimeline");
      const result = await timeline.call({ name: operation.name, args }, signal);
      return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: result };
    },
  }));
}
