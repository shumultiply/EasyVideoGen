import { z } from "zod";
import { basename, dirname, isAbsolute, join } from "node:path";
import { mkdir, readFile, writeAtomic } from "@easyvideogen/file";
import { createHash, randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { hasPendingAgentInput, type AgentRunControl } from "@/agent/runtime/control";
import type { TimelineContext } from "@easyvideogen/tools-scaffold/runtime";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";
import { noteTimelineRead, timelineReadRevision } from "@/agent/bridge/timeline";
import { assertGrantAllowsPath, type AgentTaskGrant } from "@/agent/runtime/authorization";
import {
  createTimelineSuggestion, discardTimelineSuggestion, markTimelineSuggestionApplied, registerTimelineSuggestion, resolveTimelineSuggestion,
  TimelineSuggestionError, type TimelineSuggestionContext,
} from "@/agent/runtime/timelineSuggestions";
import {
  applyHeadlessTimeline, previewHeadlessTimeline, readHeadlessTimeline, redoHeadlessTransaction, undoHeadlessTransaction,
} from "@/utils/media/timelineEditHost";
import { deliveryContractSchema } from "@/utils/media/deliveryCheck";
import { probeMedia, probeVideo } from "@/utils/media/probe";
import { fileContentHash } from "@/utils/media/contentHash";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { getTranscriptForMedia, timelineSubtitleProvider } from "@/utils/media/transcript";
import { importReferenceProject } from "@/utils/media/referenceImport";
import { sceneCutSuggestionsForClip, silenceSuggestionsForClip } from "@/utils/media/analysisSuggestions";
import { readWaveform } from "@/utils/media/waveform";
import { getExportTask } from "@/utils/media/exportTasks";
// ACT: 看帧与导出走共享服务（路由装配点登记实现），工具不导入 routes。
import { exportTimelineViaService, renderFrameViaService } from "@/utils/media/exportService";
import { assertMediaAssetAdopted, beginExportOperation, completeExportOperation, recordExportVersion, recordProductionGap, reserveProductionCapacity, resolveProductionCapacity, type ProductionAssetMediaType } from "@/agent/runtime/productionState";
import { absentFileRevision } from "@easyvideogen/node-shared/agentBridgeProtocol";
import {
  alignScriptToTranscript as alignScriptWords, buildRoughCutPlan, buildWordTimings, clipSpeed,
  edlFrameRateSchema, exportTimelineToEdl, exportTimelineToMlt, parseEdlTimeline, parseFcpxmlTimeline, parseMltTimeline, parseOtioTimeline,
  checkSubtitles as checkTimelineSubtitles, detectBeatsFromPeaks, exportTimelineToFcpxml, exportTimelineToOtio, listKeyframes as listClipKeyframes, locateClip,
  normalizeCanvasPath, timelineEditBatchLimit, timelineEditCatalog, timelineEditEntry, timelineEditTicks,
  type Timeline, type TimelineEditAssetRef, type TimelineEditCommand, type TranscriptSegmentLike,
} from "@easyvideogen/node-shared/timeline";

const headlessCanvasPath = z.string().min(1).max(4096).optional()
  .describe("无界面执行时指定目标画布的工作区相对路径；时间轴面板未打开该画布时必填，面板打开时可省略");
const getTimeline = z.strictObject({ canvasPath: headlessCanvasPath });
const showTimelineTool = z.strictObject({
  highlightClipIds: z.array(z.string().trim().min(1).max(256)).max(200).optional()
    .describe("只读高亮的片段 id；不会改变用户的选择"),
  highlightTrackIds: z.array(z.string().trim().min(1).max(256)).max(50).optional()
    .describe("只读高亮的轨道 id；不会改变用户的选择"),
  focusRange: z.strictObject({
    startTicks: timelineEditTicks("高亮区间起点"),
    endTicks: timelineEditTicks("高亮区间终点"),
  }).optional().describe("在时间轴上淡色标出的时间区间"),
  reveal: z.boolean().optional().describe("把时间轴视口滚动并缩放到 focusRange（没有 focusRange 时取高亮片段范围）；只改视口，不改用户选择与播放头"),
  message: z.string().trim().max(500).optional().describe("给用户看的一句话说明，例如正在检查什么"),
  canvasPath: headlessCanvasPath,
});
const exportTimelineOtioTool = z.strictObject({ canvasPath: headlessCanvasPath });
const exportTimelineFcpxmlTool = z.strictObject({ canvasPath: headlessCanvasPath });
const exportTimelineEdlTool = z.strictObject({ canvasPath: headlessCanvasPath });
const exportTimelineMltTool = z.strictObject({ canvasPath: headlessCanvasPath });
const importTimelineOtioTool = z.strictObject({
  path: z.string().trim().min(1).max(4096).optional().describe("工作区相对的 .otio 文件路径；与 otio 二选一"),
  otio: z.record(z.string(), z.unknown()).optional().describe("直接给出的 OTIO JSON 对象；与 path 二选一"),
  canvasPath: headlessCanvasPath,
}).refine(value => (value.path === undefined) !== (value.otio === undefined), "path 与 otio 必须二选一");
const importTimelineFcpxmlTool = z.strictObject({
  path: z.string().trim().min(1).max(4096).optional().describe("工作区相对的 .fcpxml 文件路径；与 xml 二选一"),
  xml: z.string().min(1).max(32 * 1024 * 1024).optional().describe("直接给出的 FCPXML 文本；与 path 二选一"),
  canvasPath: headlessCanvasPath,
}).refine(value => (value.path === undefined) !== (value.xml === undefined), "path 与 xml 必须二选一");
const importTimelineEdlTool = z.strictObject({
  path: z.string().trim().min(1).max(4096).optional().describe("工作区相对的 .edl 文件路径；与 text 二选一"),
  text: z.string().min(1).max(32 * 1024 * 1024).optional().describe("直接给出的 CMX 3600 EDL 文本；与 path 二选一"),
  fps: edlFrameRateSchema.optional().describe("时间码帧率：数值（如 25、23.976）或 { numerator, denominator } 有理数，范围 1–240；缺省 30fps"),
  dropFrame: z.boolean().optional().describe("按 29.97 丢帧时间码解析（每 10 分钟跳过 2 个帧号）；仅名义 30fps 支持"),
  canvasPath: headlessCanvasPath,
}).refine(value => (value.path === undefined) !== (value.text === undefined), "path 与 text 必须二选一");
const importTimelineMltTool = z.strictObject({
  path: z.string().trim().min(1).max(4096).optional().describe("工作区相对的 .mlt 文件路径；与 xml 二选一"),
  xml: z.string().min(1).max(32 * 1024 * 1024).optional().describe("直接给出的 MLT XML 文本；与 path 二选一"),
  canvasPath: headlessCanvasPath,
}).refine(value => (value.path === undefined) !== (value.xml === undefined), "path 与 xml 必须二选一");
const renderTimelineFrameTool = z.strictObject({
  canvasPath: headlessCanvasPath,
  atTicks: timelineEditTicks("抽帧时间点"),
  targetRatio: z.string().regex(/^\d+:\d+$/, "形如 16:9").optional().describe("可选：按指定画幅渲染单帧；缺省按画布推断"),
  width: z.number().int().min(16).max(4096).optional(),
  height: z.number().int().min(16).max(4096).optional(),
});
const listKeyframesTool = z.strictObject({
  clipId: z.string().min(1).max(256),
  canvasPath: headlessCanvasPath,
});
const subtitleCheckOptions = z.strictObject({
  minDurationMs: z.number().finite().positive().optional(),
  maxCharsPerLine: z.number().int().positive().optional(),
  maxLines: z.number().int().positive().optional(),
  maxCharsPerSecond: z.number().finite().positive().optional(),
});
const checkSubtitlesTool = z.strictObject({
  options: subtitleCheckOptions.optional().describe("可选 QC 阈值；缺省 200ms / 24 字每行 / 2 行 / 9 字每秒"),
  canvasPath: headlessCanvasPath,
});
// ACT: Agent 纯编辑批量入口：只接受同一目标、同一基线上的可原子应用编辑；生成/导出/改名/外部动作不在白名单。
// insertClip / relinkClipAsset 也是纯编辑，但带素材采用门：批量下发前由服务端对每条逐项复核，
// 任一失败整批拒绝、零写盘（见下方 adoptedAssetRefs）。
// ACT: 纯编辑的命令名、标签、说明与参数 schema 只有一份，来自 nodeShared 共享注册表；
// 服务端据此生成工具定义、批量校验与命令目录，Web 端需要时读同一份，不再靠命令名约定对齐参数。
// ACT: 批量入口的 tool schema 只展开紧凑的 {name,args}，逐条命令参数用 listCommands/describeCommand 按需发现；
// 执行前按共享注册表逐条解析校验，避免每次请求重复注入整套命令参数。
const pureEditOperations = timelineEditCatalog();
const timelineEditCommandName = z.string().trim().min(1).max(128).describe("纯编辑命令名；用 listCommands 查询可用命令");
const timelineEditCommandArgs = z.record(z.string(), z.unknown()).describe("该命令的参数对象；用 describeCommand 查询参数 schema");
const timelineEditCommandSchema = z.strictObject({ name: timelineEditCommandName, args: timelineEditCommandArgs });
const previewTimelineEdits = z.union([
  z.strictObject({ name: timelineEditCommandName, args: timelineEditCommandArgs, canvasPath: headlessCanvasPath }),
  z.strictObject({
    edits: z.array(timelineEditCommandSchema).min(1).max(timelineEditBatchLimit)
      .describe("按顺序预览的多条纯编辑；与提交使用同一批命令时结果和新增 id 一致"),
    canvasPath: headlessCanvasPath,
  }),
]);
const applyTimelineEdits = z.strictObject({
  edits: z.array(timelineEditCommandSchema).min(1).max(timelineEditBatchLimit).describe("按顺序应用的纯编辑命令；任一失败整批不落盘"),
  previewId: z.string().min(1).max(256).optional().describe("确认过的预览 id；提供时应用预览算出的同一份结果，草稿或画布在预览后变化会返回冲突"),
  canvasPath: headlessCanvasPath,
});
const suggestTimelineEditsTool = z.strictObject({
  commands: z.array(timelineEditCommandSchema).min(1).max(timelineEditBatchLimit)
    .describe("要交给用户复核的纯编辑命令；任一命令无效则整条建议不生成"),
  title: z.string().trim().min(1).max(200).describe("建议标题：一句话说明这次改什么"),
  summary: z.string().trim().max(2000).optional().describe("建议说明：给用户复核时展示的改动理由与影响范围"),
  canvasPath: headlessCanvasPath,
});
const applyTimelineSuggestionTool = z.strictObject({
  suggestionId: z.string().trim().min(1).max(128).describe("suggestTimelineEdits 返回的建议 id"),
  canvasPath: headlessCanvasPath,
});
const listCommands = z.strictObject({});
const describeCommand = z.strictObject({ name: z.string().trim().min(1).max(128) });
const getClip = z.strictObject({
  clipId: z.string().min(1).max(256),
  canvasPath: headlessCanvasPath,
});
const runTimelineCommand = z.strictObject({
  name: z.string().trim().min(1).max(128).describe("纯编辑命令名；用 listCommands 查询可用命令"),
  args: z.record(z.string(), z.unknown()).describe("该命令的参数对象；用 describeCommand 查询参数 schema"),
  preview: z.boolean().optional().describe("true 时只预览不提交，返回 previewId；确认后再带 previewId 提交"),
  previewId: z.string().min(1).max(256).optional().describe("预览返回的 id；提交时应用预览的同一份结果"),
  canvasPath: headlessCanvasPath,
});
const undoTimeline = z.strictObject({
  transactionId: z.string().min(1).max(256).optional().describe("要撤销的事务 id（applyTimelineEdits 回执里的 transaction.transactionId）；只在该事务仍是最近一笔时成功，期间有人工编辑会返回冲突"),
  canvasPath: headlessCanvasPath,
});
const redoTimeline = z.strictObject({
  transactionId: z.string().min(1).max(256).optional().describe("要重做的撤销对应的事务 id；省略时重做该画布最近一次无界面撤销"),
  canvasPath: headlessCanvasPath,
});
const exportTimeline = z.strictObject({
  contract: deliveryContractSchema.describe("本片交付合同，必须显式提交：shots=用户确认的镜头清单（允许空数组）；sound 完整声明 mode 与配音/音效/音乐媒体路径；subtitles 必须为布尔值。省略合同不得从 Agent 导出"),
  rangeStartTicks: timelineEditTicks("入出点导出范围的起点").optional().describe("只导出时间轴的一段；必须与 rangeEndTicks 同时提供"),
  rangeEndTicks: timelineEditTicks("入出点导出范围的终点").optional().describe("只导出时间轴的一段；必须与 rangeStartTicks 同时提供"),
  targetRatio: z.string().trim().regex(/^\d{1,3}:\d{1,3}$/).refine(value => {
    const [width, height] = value.split(":").map(Number);
    return width > 0 && height > 0;
  }, "targetRatio 的两边都必须大于 0，例如 16:9").optional().describe("成片目标画幅，例如 16:9 或 9:16，两边必须为正整数。无人值守必须显式提交合法比例，不会从画布或源媒体推断"),
  allowTextUnavailable: z.boolean().optional().describe("仅在用户明确选择“移除无法渲染的文字并导出”时传 true；默认缺省，文字不可渲染会直接失败"),
  canvasPath: z.string().min(1).optional().describe("可选：导出指定工作区画布/分支时间轴，用于备选方案分支；缺省使用当前 run 绑定的画布"),
});

const getTranscriptTool = z.strictObject({
  mediaPath: z.string().trim().min(1).max(4096).optional().describe("工作区相对媒体路径；交给 ASR provider 转写时必填"),
  canvasPath: headlessCanvasPath.describe("无界面读取画布内已有字幕转写时必填（providerId=timelineSubtitle 默认回退）"),
  providerId: z.string().trim().min(1).max(64).optional().describe("指定 ASR provider；省略按优先级回退（whisperCli → timelineSubtitle）"),
  language: z.string().trim().min(1).max(32).optional().describe("语言提示，例如 zh、en"),
}).refine(value => value.mediaPath !== undefined || value.canvasPath !== undefined, "mediaPath 或 canvasPath 至少提供一个");
const transcriptSegmentTool = z.strictObject({
  startSeconds: z.number().finite().min(0).describe("段起点（秒）"),
  endSeconds: z.number().finite().positive().describe("段终点（秒）"),
  text: z.string().min(1).max(10_000).describe("该段转写文本"),
}).refine(value => value.endSeconds > value.startSeconds, "endSeconds 必须大于 startSeconds");
const transcriptSegmentsTool = z.array(transcriptSegmentTool).min(1).max(5000)
  .describe("带时码转写段（秒）；直接给定时不调用 ASR，按源媒体时间解释（与 getTranscript 的 whisper 输出一致）");
const alignScriptToTranscriptTool = z.strictObject({
  script: z.string().trim().min(1).max(100_000)
    .describe("逐字稿或脚本；按拉丁空格、CJK 逐字切词后与转写求最大公共子序列，返回匹配词与覆盖率"),
  segments: transcriptSegmentsTool.optional(),
  canvasPath: headlessCanvasPath,
  clipId: z.string().trim().min(1).max(256).optional()
    .describe("画布中的片段 id；给出时按该片段素材转写，并返回词时间基准与片段 id"),
  mediaPath: z.string().trim().min(1).max(4096).optional().describe("工作区相对媒体路径；直接从该素材转写"),
  providerId: z.string().trim().min(1).max(64).optional().describe("指定 ASR provider；省略按优先级回退"),
  language: z.string().trim().min(1).max(32).optional().describe("语言提示，例如 zh、en"),
}).refine(value => value.segments !== undefined || value.clipId !== undefined || value.mediaPath !== undefined || value.canvasPath !== undefined,
  "segments、clipId、mediaPath 或 canvasPath 至少提供一个");
const suggestRoughCutTool = z.strictObject({
  canvasPath: headlessCanvasPath,
  clipId: z.string().trim().min(1).max(256).describe("要粗剪的片段 id"),
  script: z.string().trim().min(1).max(100_000).describe("逐字稿或脚本；只保留与脚本匹配的词对应的片段区间"),
  segments: transcriptSegmentsTool.optional(),
  mergeGapSeconds: z.number().finite().min(0).max(10).optional()
    .describe("相邻保留区间之间不超过该秒数的空隙一并保留，默认 0.3 秒；越大切点越少"),
  paddingSeconds: z.number().finite().min(0).max(5).optional().describe("保留区间两端向外留白秒数，默认 0"),
  providerId: z.string().trim().min(1).max(64).optional().describe("指定 ASR provider；省略按优先级回退"),
  language: z.string().trim().min(1).max(32).optional().describe("语言提示，例如 zh、en"),
});
const analyzeSilenceSuggestionsTool = z.strictObject({
  canvasPath: z.string().trim().min(1).max(4096).describe("目标画布工作区相对路径"),
  clipId: z.string().trim().min(1).max(256),
  mediaPath: z.string().trim().min(1).max(4096).optional().describe("可选：覆盖片段素材路径（默认用 clip.assetRef.path）"),
  noiseDb: z.number().min(-80).max(-5).optional().describe("静音阈值，默认 -35dB"),
  minSeconds: z.number().min(0.1).max(60).optional().describe("最短静音区间，默认 0.5s"),
});
const analyzeSceneSuggestionsTool = z.strictObject({
  canvasPath: z.string().trim().min(1).max(4096).describe("目标画布工作区相对路径"),
  clipId: z.string().trim().min(1).max(256),
  mediaPath: z.string().trim().min(1).max(4096).optional().describe("可选：覆盖片段素材路径（默认用 clip.assetRef.path）"),
  threshold: z.number().min(0.01).max(0.9).optional().describe("场景变化阈值，默认 0.3"),
});
const getAudioWaveformTool = z.strictObject({
  mediaPath: z.string().trim().min(1).max(4096).optional().describe("工作区相对媒体路径；省略时用 canvasPath+clipId 的片段素材"),
  canvasPath: z.string().trim().min(1).max(4096).optional().describe("画布路径；与 clipId 一起用于定位片段素材"),
  clipId: z.string().trim().min(1).max(256).optional(),
  buckets: z.number().int().min(64).max(20000).optional().describe("峰值桶数，默认 2000"),
}).refine(value => value.mediaPath !== undefined || (value.canvasPath !== undefined && value.clipId !== undefined), "mediaPath 或 canvasPath+clipId 至少提供一组");
const inspectReferenceProjectTool = z.strictObject({
  files: z.array(z.string().trim().min(1).max(4096)).min(1).max(20).describe("工作区相对文件路径（参考工程 JSON 等）；只读导入，不写画布"),
});
const analyzeBeatsTool = z.strictObject({
  canvasPath: z.string().trim().min(1).max(4096).optional().describe("画布路径；与 clipId 一起定位片段素材"),
  clipId: z.string().trim().min(1).max(256).optional(),
  mediaPath: z.string().trim().min(1).max(4096).optional().describe("工作区相对媒体路径；直接分析该素材"),
  peaks: z.array(z.number().finite()).min(2).max(20000).optional()
    .describe("波形峰值数组（0..1，等间隔）；直传时需同时给 sampleRateHz，且不需要 FFmpeg"),
  sampleRateHz: z.number().finite().positive().max(10000).optional().describe("每秒峰值个数；直传 peaks 时必填"),
  minBpm: z.number().finite().min(20).max(300).optional().describe("最慢节拍，默认 60"),
  maxBpm: z.number().finite().min(20).max(400).optional().describe("最快节拍，默认 200"),
  sensitivity: z.number().finite().min(0).max(1).optional().describe("起音灵敏度 0..1，默认 0.5；越大越容易把弱起音算作节拍"),
})
  .refine(value => value.peaks !== undefined || value.mediaPath !== undefined || (value.canvasPath !== undefined && value.clipId !== undefined),
    "peaks、mediaPath 或 canvasPath+clipId 至少提供一组")
  .refine(value => value.peaks === undefined || value.sampleRateHz !== undefined, "直传 peaks 时必须提供 sampleRateHz（每秒峰值个数）");

const readOperations = [
  {
    name: "getTimeline", label: "读取时间轴", parameters: getTimeline,
    description: "读取画布时间轴：状态、校验问题、timebase、fps、总时长、全部轨道和片段，以及 draftRevision（草稿版本）、documentRevision（磁盘版本）与最近一笔事务回执。面板打开时额外返回 uiContext：用户当前选中片段/轨道、播放头、可见时间范围与写权威（writable 及原因），据此定位用户正在处理的片段；面板未打开该画布时读磁盘并标 source=disk，此时没有 uiContext；完全没有面板写权威时传 canvasPath，服务端读已保存版本并标 source=headless。所有写操作先用本工具取得 clipId/trackId、tick 单位和 revision，再执行；预览后手动编辑过时间轴时，旧 previewId 会返回冲突。",
  },
  {
    name: "showTimeline", label: "展示时间轴视图", parameters: showTimelineTool,
    description: "在已打开的时间轴面板上做只读高亮：片段外框、轨道底色与时间区间，并可带一句说明；不改变用户的选择与播放头，也不修改或提交任何编辑，用户一操作高亮就消失。reveal=true 时把视口滚动并缩放到指定区间，用于让用户直接看到检查位置。时间轴面板未打开时明确报错。先用 getTimeline 读 uiContext 定位用户当前视图，再用本工具标出要检查的片段或区间；需要改时间轴请用 previewTimelineEdits/applyTimelineEdits 或 suggestTimelineEdits。",
  },
  {
    name: "getTranscript", label: "读取媒体转写", parameters: getTranscriptTool,
    description: "按带时码的 ASR provider 读取媒体或画布字幕的转写：优先 whisperCli（需要 WHISPER_BIN/模型），不可用时回退 timelineSubtitle（读取指定画布已有文字片段）。返回 providerId/segments/text/fallback/attempts；不可用或失败返回明确中文错误，不返回空文本。只读，不写时间轴。",
  },
  {
    name: "alignScriptToTranscript", label: "对齐脚本与转写", parameters: alignScriptToTranscriptTool,
    description: "只读把逐字稿与转写做词级对齐：拉丁按词、CJK 逐字切分，归一化大小写/全角/标点后求最大公共子序列，返回匹配词的脚本下标、转写下标与起止秒，两侧未匹配项和覆盖率。可直接传 segments，或传 clipId/mediaPath 由 ASR 或画布字幕取转写；对齐只在保序范围内匹配，乱序、插入、替换的词不匹配。只读不写时间轴；确认口播范围后用 suggestRoughCut 生成粗剪草案。",
  },
  {
    name: "suggestRoughCut", label: "生成粗剪建议", parameters: suggestRoughCutTool,
    description: "只读按文稿生成粗剪草案：先对齐脚本与转写，只保留匹配词的时间区间（短间隙按阈值合并、两端可留白），把源时间按片段 start/trimIn/speed 映射到时间轴，用 splitClipAt/updateClipTrim/removeClip 纯命令表达并从右到左生成（命令可整批应用），返回 keep/drop、commands 草案与 warnings，不写盘、不提交。文字/字幕片段、缺少素材路径或轨道锁定的片段直接报中文错误。确认后先 previewTimelineEdits 预览差异，再 applyTimelineEdits 提交；需要用户逐条复核时用 suggestTimelineEdits 生成建议再 applyTimelineSuggestion。单批最多 60 条命令，命令过多时增大合并间隙或分批提交。",
  },
  {
    name: "inspectReferenceProject", label: "读取参考工程", parameters: inspectReferenceProjectTool,
    description: "只读解析参考工程文件（当前支持通用 JSON shot list；rea-video/vdeconstruct 适配器预留），返回镜头清单、目标时间轴占位建议与 warnings。不写画布、不生成素材；确认后用 applyTimelineEdits 把建议落成片段。",
  },
  {
    name: "analyzeSilenceSuggestions", label: "静音分析建议", parameters: analyzeSilenceSuggestionsTool,
    description: "用 FFmpeg silencedetect 分析片段素材，把静音区间映射到时间轴 tick，生成保守的原生命令建议（首/尾静音 updateClipTrim、内部静音 splitClipAt），不自动删除、不写盘。返回建议草案与 notes；用户/Agent 确认后用 suggestTimelineEdits + applyTimelineSuggestion 提交。变速片段当前不支持该分析。",
  },
  {
    name: "analyzeSceneSuggestions", label: "场景切点建议", parameters: analyzeSceneSuggestionsTool,
    description: "用 FFmpeg 场景检测分析片段素材，把场景切换点映射到时间轴 tick，生成 splitClipAt 建议（过滤边界/已有键帧/重复点），不写盘、不自动切分。",
  },
  {
    name: "getAudioWaveform", label: "读取音频波形峰值", parameters: getAudioWaveformTool,
    description: "读取媒体音轨的归一化峰值（按桶），用于 Agent 判断节奏/静音位置或向前端提供数据。只读：不写时间轴、不登记素材；结果按素材指纹缓存。无音轨/解码失败/超长返回明确中文错误。",
  },
  {
    name: "analyzeBeats", label: "分析节拍", parameters: analyzeBeatsTool,
    description: "只读检测节拍：对片段素材的音频波形或直接给出的峰值序列做能量差分与 onset 检测，用起音间隔与自相关估计 BPM（默认搜索 60–200），返回 bpm、节拍秒数 beats 与置信度 confidence，并给出 warnings。输入可用 canvasPath+clipId 或 mediaPath 读取素材波形（需要 FFmpeg），也可直接传 peaks + sampleRateHz（每秒峰值个数，不需要 FFmpeg）；buckets 由服务端按素材时长自动选择，峰值采样率过低会写进 warnings。节拍时间是源媒体时间，变速/倒放片段的换算会写进 warnings。置信度低或 warnings 非空时不要直接按节拍切分。下一步可用这些节拍对齐切点（切分命令用时间轴 tick，秒数乘以 timebase），或用 addMarker 在标尺上生成节拍标记。只读：不写时间轴、不登记素材。",
  },
  {
    name: "renderTimelineFrame", label: "渲染时间轴单帧", parameters: renderTimelineFrameTool,
    description: "按固定时间轴快照在 atTicks 处渲染一张 PNG（字幕/图形/变换与正式导出同一套计划），返回工作区相对路径、时间点、尺寸与 sha256。只读快照，不登记素材、不写制作记录；用于 Agent 核对自己对画面/字幕的修改。面板打开时渲染用户当前草稿；面板未打开时传 canvasPath 读已保存版本。",
  },
  {
    name: "exportTimelineOtio", label: "导出 OTIO 交换工程", parameters: exportTimelineOtioTool,
    description: "把当前时间轴导出为 OpenTimelineIO JSON（有限子集：轨道/片段/源引用/源内裁剪/空隙；文字片段写成时间轴 marker），返回工作区相对路径、片段数与 marker 数。用于与 Resolve/Premiere 等交换；不承诺无损往返，转场/变换/关键帧不导出。面板打开时用当前草稿，无面板时传 canvasPath 读已保存版本。",
  },
  {
    name: "exportTimelineFcpxml", label: "导出 FCPXML 交换工程", parameters: exportTimelineFcpxmlTool,
    description: "把当前时间轴导出为 FCPXML 1.10 有限子集（主故事线视频轨、gap、其余视频/音频轨、源入点/时长），返回工作区相对路径、片段数与 warnings。文字/字幕、转场、变换、关键帧、音量与淡变、轨道音量/不透明度等不导出并在 warnings 声明；不承诺无损往返。面板打开时用当前草稿，无面板时传 canvasPath 读已保存版本。",
  },
  {
    name: "exportTimelineEdl", label: "导出 EDL 剪辑表", parameters: exportTimelineEdlTool,
    description: "把当前时间轴导出为 CMX 3600 EDL（按 fps 换算非丢帧时间码），返回工作区相对路径、事件数与 warnings。只导第一条视频轨并列出所有音频轨通道；速度/倒放/定格/转场/效果/关键帧以 UNSUPPORTED 注释声明；不承诺无损往返。面板打开时用当前草稿，无面板时传 canvasPath 读已保存版本。",
  },
  {
    name: "exportTimelineMlt", label: "导出 MLT 工程", parameters: exportTimelineMltTool,
    description: "把当前时间轴导出为 MLT XML（Shotcut/Kdenlive 工程格式），返回工作区相对路径、片段数与 warnings。含视频/图片/音频 producer、playlist、tractor 与 gap；速度用 timewarp，倒放/定格/转场/效果/关键帧以注释声明；不承诺无损往返。面板打开时用当前草稿，无面板时传 canvasPath 读已保存版本。",
  },
  {
    name: "importTimelineOtio", label: "导入 OTIO 交换工程", parameters: importTimelineOtioTool,
    description: "只读解析 OpenTimelineIO JSON（Timeline.1/Stack.1/Track.1/Clip.2/Gap.1）为时间轴草案，返回轨道、片段、timebase、fps、总时长与 warnings，不写盘、不产生撤销。整轴替换必须由用户在时间轴面板用「导入 OTIO」确认后提交（一次撤销）；只想采纳部分片段时用 previewTimelineEdits + applyTimelineEdits 的 insertClip 等纯编辑提交，改动多时先用 suggestTimelineEdits 让用户复核。文字片段在 OTIO 里是 marker，导入不会重建，转场/效果/多机位/嵌套序列等会逐项写进 warnings。",
  },
  {
    name: "importTimelineFcpxml", label: "导入 FCPXML 交换工程", parameters: importTimelineFcpxmlTool,
    description: "只读解析 FCPXML 1.10（主故事线 asset-clip/gap/sync-clip、按 lane 分组的附属片段、timeMap 恒定变速）为时间轴草案，返回轨道、片段、timebase、fps、总时长与 warnings，不写盘、不产生撤销。整轴替换必须由用户在时间轴面板用「导入 FCPXML」确认后提交（一次撤销）；只想采纳部分片段时用 previewTimelineEdits + applyTimelineEdits 的 insertClip 等纯编辑提交。媒体引用必须是工作区相对路径（或能按 FCPXML 文件目录换算），URL/本地绝对路径会告警跳过；title/转场/效果/marker/keyword/复合片段等逐项写进 warnings。",
  },
  {
    name: "importTimelineEdl", label: "导入 EDL 剪辑表", parameters: importTimelineEdlTool,
    description: "只读解析 CMX 3600 EDL（TITLE/FCM/事件行与 FROM CLIP NAME/FROM FILE 注释）为时间轴草案，返回轨道、片段、事件数、timebase、fps、总时长与 warnings，不写盘、不产生撤销。CMX 3600 不写帧率，缺省按 30fps 换算并在 warnings 说明；可用 fps（数值或 { numerator, denominator }，范围 1–240）指定 23.976/25/24 等帧率，用 dropFrame 按 29.97 丢帧时间码换算。整轴替换必须由用户在时间轴面板用「导入 EDL」确认后提交（一次撤销）；只想采纳部分片段时用 previewTimelineEdits + applyTimelineEdits 的 insertClip 等纯编辑提交。FROM FILE 必须是工作区相对路径，URL/本地绝对路径会告警跳过；多视频轨/文字/转场/特效等以 UNSUPPORTED 注释逐项写进 warnings，源时长与记录时长不一致的事件按两者比值还原变速。",
  },
  {
    name: "importTimelineMlt", label: "导入 MLT 工程", parameters: importTimelineMltTool,
    description: "只读解析 MLT XML（Shotcut/Kdenlive 的 profile/producer/playlist/tractor 子集）为时间轴草案，返回轨道、片段、timebase、fps、总时长与 warnings，不写盘、不产生撤销。entry 的 in/out 是闭区间帧号；avformat/qimage 资源按扩展名识别素材类型，timewarp 按 warp_speed 还原变速。整轴替换必须由用户在时间轴面板用「导入 MLT」确认后提交（一次撤销）；只想采纳部分片段时用 previewTimelineEdits + applyTimelineEdits 的 insertClip 等纯编辑提交。媒体引用必须是工作区相对路径，URL/本地绝对路径会告警跳过；滤镜、非结构性转场、链、字幕生产器与 kdenlive 私有属性逐项写进 warnings。",
  },
] as const;

const commandOperations = [
  {
    name: "listCommands", label: "列出时间轴命令", parameters: listCommands,
    description: "列出所有纯编辑命令与参数 schema（名称、标签、说明、读写属性）。Agent 先发现可用命令，再用 describeCommand 查看单个命令参数，然后 previewTimelineEdits/applyTimelineEdits 或 runTimelineCommand 执行。",
  },
  {
    name: "describeCommand", label: "查看时间轴命令", parameters: describeCommand,
    description: "返回单个纯编辑命令的完整说明和参数 JSON schema；name 来自 listCommands。",
  },
  {
    name: "getClip", label: "读取单个片段", parameters: getClip,
    description: "读取指定片段的完整字段与所属轨道；面板打开时读同一份草稿，无面板时用 canvasPath 读已保存版本。",
  },
  {
    name: "listKeyframes", label: "读取属性关键帧", parameters: listKeyframesTool,
    description: "读取片段所有属性的关键帧（局部 tick、值、缓动），用于编辑前确认现状。只读；面板打开时读当前草稿，无面板时传 canvasPath。",
  },
  {
    name: "checkSubtitles", label: "检查字幕质量", parameters: checkSubtitlesTool,
    description: "只读检查文字轨字幕：空正文、重叠、时长过短、单行过长、行数过多、阅读速度过高、越界等，返回每条问题的 clipId/code/severity/中文说明。可传阈值覆盖默认值；不修改时间轴。",
  },
  {
    name: "runTimelineCommand", label: "执行单条时间轴命令", parameters: runTimelineCommand,
    description: "按命令目录执行一条纯编辑：preview:true 时只预览并返回 previewId；确认后带 previewId 提交同一份结果；不带 preview 直接提交。与 applyTimelineEdits 共用共享规则、素材采用门与撤销语义；面板未打开时传 canvasPath 走无界面宿主。",
  },
  {
    // ACT: 预览与批量共用同一份注册表参数 schema；它只读，名称不在纯编辑白名单，因此进不了批量白名单。
    name: "previewTimelineEdits", label: "预览时间轴编辑", parameters: previewTimelineEdits,
    description: "只读预览纯编辑的结果，不写入磁盘、不产生撤销记录。可传单条 {name,args}，也可传 {edits:[{name,args}...]} 整批预览。返回完整差异（片段新增/移除/起点/时长/入出点/正文/启用/音量/变换/来源，轨道新增/移除/隐藏/静音/锁定/顺序，顶层名称与字幕样式）、新增片段真实 id、受影响对象与总时长变化；同时返回 previewId 和 baseDraftRevision。确认后把 previewId 传给 applyTimelineEdits 提交同一份结果；预览后手动编辑会让旧 previewId 返回冲突。面板未打开时传 canvasPath，由服务端无界面预览同一套规则。",
  },
  {
    name: "suggestTimelineEdits", label: "生成时间轴修改建议", parameters: suggestTimelineEditsTool,
    description: "把一批纯编辑生成可复核的修改建议：先按共享规则校验命令、目标画布与基线，再用现有预览入口算出完整差异，返回建议 id、建议内容和预览 id；不写盘、不产生撤销记录。建议交给用户复核，确认后用 applyTimelineSuggestion 提交同一份结果。建议有有效期，过期、画布或基线变化后需要重新生成；默认直接编辑的任务不需要走建议，只有需要用户逐条确认的修改才用它。",
  },
  {
    name: "applyTimelineSuggestion", label: "提交时间轴修改建议", parameters: applyTimelineSuggestionTool,
    description: "提交一条此前生成的修改建议：先复核建议未过期、目标画布与基线未变、命令集未换代次，再应用预览算出的同一份结果落盘，一次撤销，回执带 suggestionId。过期、基线变化、未知建议、锁定轨或命令无效都直接报冲突且零写盘；不能借建议入口提交未经建议的命令。",
  },
  {
    name: "applyTimelineEdits", label: "批量编辑时间轴", parameters: applyTimelineEdits,
    description: "在同一目标画布、同一基线上按序原子应用多条纯编辑（移动/裁剪/属性/轨道/切分/删除/占位/插入片段/重新链接资产），一次 CAS 落盘、一条撤销，按序返回每项结果；任一项失败整批零落盘。插入片段与重新链接资产会先逐条通过素材采用门，任一未采用整批拒绝；生成、导出、改名等外部动作不能用批量入口。先用 previewTimelineEdits 预览；确认后把返回的 previewId 一并提交，提交会应用预览的同一份结果（新增片段 id 不变），预览后草稿或画布变化会返回冲突要求重新预览。面板未打开时传 canvasPath，由服务端无界面提交（同一共享规则、迁移备份与 CAS）。",
  },
  {
    name: "undoTimeline", label: "撤销时间轴编辑", parameters: undoTimeline,
    description: "撤销当前画布最近一笔编辑（含 Agent 自己的批量编辑），一次一条历史；撤销结果会立即落盘并返回回执。传 transactionId 只撤销自己的那笔事务：期间有人工编辑会返回冲突且不撤销。面板打开时撤销 Web 历史；面板未打开时传 canvasPath + transactionId，撤销服务端无界面宿主记录的事务（事务记录已落盘，服务重启后仍可撤销；撤销后可用 redoTimeline 重做）。",
  },
  {
    name: "redoTimeline", label: "重做时间轴编辑", parameters: redoTimeline,
    description: "重做当前画布最近一次被撤销的编辑；重做结果会立即落盘并返回回执。面板打开时重做 Web 历史；面板未打开时传 canvasPath 重做服务端无界面宿主最近一次撤销（事务记录已落盘，服务重启后仍可重做），可选 transactionId 指定要重做的撤销；撤销之后时间轴又被改动会返回冲突且不重做。",
  },
  {
    name: "exportTimeline", label: "导出成片", parameters: exportTimeline,
    description: "把指定画布时间轴合成导出 MP4。导出前会先落定面板草稿，并检查 Agent 上次读取/编辑确认的草稿是否仍是当前草稿：期间有人工编辑会返回 EXPORT_TIMELINE_CHANGED 且不导出，需要重新读取确认版本后再导出；面板未打开时传 canvasPath 直接导出已保存快照。导出回执带实际使用的 timelineRevision。最终导出计划生成后执行一次交付核验。必须显式提交 targetRatio（成片目标画幅，无人值守强制）；可选传入 rangeStartTicks/rangeEndTicks 只导出时间轴的一段（入出点范围），任务重试沿用同一范围；必须显式提交 contract：shots 是用户确认的镜头清单（允许空数组）；sound 完整声明 mode 与配音/音效/音乐媒体路径，mode=none 会拒绝可听音频并要求成片无音频流，mode=post 逐项核对每类媒体进入最终混音，mode=native 必须存在可听的原生音频输入，并拒绝任何可听的后期音频输入；subtitles 必须显式布尔值，按最终实际渲染的文字检查，allowTextUnavailable 与 subtitles=true 不能同时成立。缺镜头、缺指定音频或缺字幕直接报错，不生成凭证文件。手动旧项目导出保留原兼容路径。产物写入 assets/timeline/ 并注册素材库；缺素材或文字滤镜不可用时直接报错，不会静默跳过片段。遇到 TIMELINE_TEXT_UNAVAILABLE 时先询问用户；只有用户明确选择移除文字后，才带 allowTextUnavailable:true 重试。导出成功不等于视觉验收，仍需抽帧核对人物、动作、字幕与产品。",
  },
] as const;

// ACT: 工具顺序与拆分前保持一致：读取工具、共享注册表生成的纯编辑工具、其余命令与导出工具。
const operations = [...readOperations, ...pureEditOperations, ...commandOperations];

/** 纯编辑命令目录来自共享注册表：Agent 可发现、可描述，不再维护第三份命令清单。 */
function commandCatalogEntry(name: string) {
  const entry = timelineEditEntry(name);
  if (!entry) return undefined;
  return {
    name: entry.name,
    label: entry.label,
    description: entry.description,
    category: "clip",
    readOnly: false,
    destructive: entry.name === "removeClip" || entry.name === "splitClipAt",
    parameters: z.toJSONSchema(entry.parameters, { io: "input", target: "draft-07" }),
  };
}

/** 带素材采用门的纯编辑工具名；批量里的同名项也要逐条过门。 */
const adoptedAssetGateNames = new Set(["insertClip", "relinkClipAsset"]);
type AdoptedAssetRef = TimelineEditAssetRef;

/**
 * 取出本次调用里需要过素材采用门的 assetRef：
 * - 单条 insertClip / relinkClipAsset：一条；
 * - applyTimelineEdits：按 edits 顺序取出每条 insertClip / relinkClipAsset 的 assetRef。
 * 采用门在批量下发到 Web 之前逐条执行，任一失败整批拒绝、零写盘。
 */
function adoptedAssetRefs(name: string, args: unknown): AdoptedAssetRef[] {
  const refOf = (entry: { name?: unknown; args?: unknown }): AdoptedAssetRef | undefined => {
    if (typeof entry.name !== "string" || !adoptedAssetGateNames.has(entry.name)) return undefined;
    return (entry.args as { assetRef?: AdoptedAssetRef } | undefined)?.assetRef;
  };
  if (name === "applyTimelineEdits") {
    const edits = (args as { edits?: unknown }).edits;
    if (!Array.isArray(edits)) return [];
    return edits
      .map(edit => refOf(edit as { name?: unknown; args?: unknown }))
      .filter((ref): ref is AdoptedAssetRef => ref !== undefined);
  }
  const ref = refOf({ name, args });
  return ref ? [ref] : [];
}

/**
 * 素材采用门：本轮制作记录里的候选必须已通过独立审查或正式选中；外部资产不受影响。
 * 批量与建议提交都要在真正下发写入口前逐条过门，任一未采用整批拒绝、零写盘。
 */
async function assertAdoptedAssets(
  cwd: string,
  productionSessionFile: string | undefined,
  control: AgentRunControl | undefined,
  name: string,
  args: unknown,
) {
  if (!productionSessionFile) return;
  for (const ref of adoptedAssetRefs(name, args)) {
    const kind: ProductionAssetMediaType = ref.kind === "image" ? "image" : ref.kind === "audio" ? "audio" : ref.kind === "text" ? "subtitle" : "video";
    await assertMediaAssetAdopted(cwd, productionSessionFile, {
      ...(ref.path ? { assetPath: ref.path } : {}),
      assetId: ref.assetId,
      ...(ref.nodeId ? { nodeId: ref.nodeId } : {}),
      ...(ref.shotId ? { shotId: ref.shotId } : {}),
      ...(ref.canvasPath ? { canvasPath: ref.canvasPath } : {}),
      mediaType: kind,
      scope: { goal: control?.goal, canvasId: control?.canvasId, branchId: control?.branchId, ...(control?.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}) },
    });
  }
}

function headlessCanvasPathArg(args: Record<string, unknown>) {
  const value = args.canvasPath;
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function assertHeadlessGrant(grant: AgentTaskGrant | undefined, canvasPath: string) {
  if (grant?.targetResources?.timelinePaths?.length) assertGrantAllowsPath(grant, "timelinePaths", canvasPath);
}

/** 面板打开该画布时，用同一份草稿与版本构造建议校验目标。 */
async function readPanelTimelineContext(timeline: TimelineContext, canvasPath: string, signal: AbortSignal | undefined): Promise<TimelineSuggestionContext> {
  const state = await timeline.call({ name: "getTimelineState", args: {} }, signal) as
    { timeline?: unknown; draftRevision?: unknown; documentRevision?: unknown } | undefined;
  if (!state || !state.timeline || typeof state.timeline !== "object") throw new Error("当前面板没有可读取的时间轴草稿；本次没有处理建议");
  return {
    timeline: state.timeline as Timeline,
    canvasPath,
    ...(typeof state.draftRevision === "number" ? { draftRevision: state.draftRevision } : {}),
    ...(typeof state.documentRevision === "string" ? { documentRevision: state.documentRevision } : {}),
    source: "draft",
  };
}

/** 无界面路径用已保存快照构造建议校验目标。 */
async function readDiskTimelineContext(cwd: string, canvasPath: string): Promise<TimelineSuggestionContext> {
  const snapshot = await readHeadlessTimeline(cwd, canvasPath);
  return { timeline: snapshot.timeline, canvasPath, documentRevision: snapshot.revision, source: "headless" };
}

/** 按面板草稿或无界面快照读取当前时间轴；文稿工具与只读读取工具共用同一份读取优先级。 */
async function readTimelineForAgentTool(
  cwd: string,
  timeline: TimelineContext | undefined,
  routeToHeadless: boolean,
  canvasPath: string,
  signal: AbortSignal | undefined,
  grant: AgentTaskGrant | undefined,
): Promise<{ timeline: Timeline; meta: Record<string, unknown> }> {
  if (timeline?.canvasPath && !routeToHeadless) {
    const state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as
      { timeline?: unknown; source?: unknown; draftRevision?: unknown; documentRevision?: unknown; agentSynced?: unknown } | undefined;
    if (!state || !state.timeline || typeof state.timeline !== "object") throw new Error("当前面板没有可读取的时间轴草稿");
    return {
      timeline: state.timeline as Timeline,
      meta: {
        source: state.source === "draft" ? "draft" : "disk",
        draftRevision: state.draftRevision,
        documentRevision: state.documentRevision,
        agentSynced: state.agentSynced,
      },
    };
  }
  if (!canvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
  assertHeadlessGrant(grant, canvasPath);
  const snapshot = await readHeadlessTimeline(cwd, canvasPath);
  return { timeline: snapshot.timeline, meta: { source: "headless", draftRevision: 0, documentRevision: snapshot.revision, canvasPath } };
}

/** 工具参数里显式给出的转写段；给了就不再调用 ASR。 */
function transcriptArgSegments(args: Record<string, unknown>): TranscriptSegmentLike[] | undefined {
  const value = args.segments;
  if (!Array.isArray(value) || !value.length) return undefined;
  return value as TranscriptSegmentLike[];
}

/**
 * 取带时码转写：显式 segments > 媒体 ASR > 画布已有字幕。
 * 返回 providerId 让调用方判断词时间基准：画布字幕是时间轴时间，其余是源媒体时间。
 */
async function resolveToolTranscript(
  cwd: string,
  args: Record<string, unknown>,
  explicitSegments: TranscriptSegmentLike[] | undefined,
  mediaPath: string,
  canvasPath: string,
  signal: AbortSignal | undefined,
): Promise<{ segments: TranscriptSegmentLike[]; providerId: string; fallback: boolean }> {
  if (explicitSegments?.length) return { segments: explicitSegments, providerId: "caller", fallback: false };
  const providerId = typeof args.providerId === "string" ? args.providerId.trim() : "";
  const language = typeof args.language === "string" ? args.language.trim() : "";
  if (mediaPath) {
    const result = await getTranscriptForMedia(cwd, mediaPath, {
      ...(canvasPath ? { canvasPath } : {}),
      ...(providerId ? { providerId } : {}),
      ...(language ? { language } : {}),
      signal,
    });
    return { segments: result.segments, providerId: result.providerId, fallback: result.fallback };
  }
  if (!canvasPath) throw new Error("缺少转写来源：请提供 segments、mediaPath，或画布路径以读取画布字幕");
  if (providerId && providerId !== timelineSubtitleProvider.id) {
    throw new Error(`转写服务 ${providerId} 需要媒体路径；只有画布字幕可以不传 mediaPath`);
  }
  const result = await timelineSubtitleProvider.transcribe({ cwd, mediaPath: "", canvasPath, ...(language ? { language } : {}), signal });
  return { segments: result.segments, providerId: result.providerId, fallback: false };
}

/** 把工具参数里的 {name,args} 列表收敛成共享纯编辑命令；非对象或缺少命令名直接拒绝。 */
function editCommandList(value: unknown): TimelineEditCommand[] {
  if (!Array.isArray(value) || !value.length) throw new Error("批量编辑需要非空的命令数组");
  return value.map(edit => {
    const item = edit as { name?: unknown; args?: unknown } | undefined;
    if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.name) throw new Error("批量编辑缺少命令名");
    return {
      name: item.name,
      args: item.args && typeof item.args === "object" && !Array.isArray(item.args) ? item.args as Record<string, unknown> : {},
    };
  });
}

/**
 * 按共享纯编辑注册表逐条校验 {name,args} 并返回规范化后的命令。
 * 工具 schema 不再展开逐条命令参数，白名单与参数约束仍以注册表为准；任一命令不合法整批拒绝。
 */
function validateTimelineEditCommands(commands: readonly TimelineEditCommand[]): TimelineEditCommand[] {
  return commands.map((command, index) => {
    const entry = timelineEditEntry(command.name);
    if (!entry) {
      throw new Error(`第 ${index + 1} 条命令不在纯编辑白名单内：${command.name || "未知命令"}；请先用 listCommands 查询可用命令`);
    }
    try {
      return { name: entry.name, args: entry.parameters.parse(command.args) as Record<string, unknown> };
    } catch (error) {
      throw new Error(`第 ${index + 1} 条命令（${entry.name}）参数不合法：${error instanceof Error ? error.message : String(error)}；请用 describeCommand 查看参数 schema`);
    }
  });
}

function headlessEditList(args: Record<string, unknown>): TimelineEditCommand[] {
  if (Array.isArray(args.edits)) return editCommandList(args.edits);
  if (typeof args.name === "string" && args.name) return editCommandList([{ name: args.name, args: args.args }]);
  throw new Error("批量编辑需要提供 edits 数组或单条命令 name");
}

/** 从一次调用中取出 updateTrackSettings 的轨道与锁请求；单条命令、批量与直接调用共用。 */
function trackLockPatches(name: string, args: unknown): { trackId: string; locked?: boolean }[] {
  const of = (entry: { name?: unknown; args?: unknown }): { trackId: string; locked?: boolean }[] => {
    if (entry.name !== "updateTrackSettings" || !entry.args || typeof entry.args !== "object" || Array.isArray(entry.args)) return [];
    const record = entry.args as { trackId?: unknown; locked?: unknown };
    if (typeof record.trackId !== "string" || !record.trackId) return [];
    return [{ trackId: record.trackId, ...(typeof record.locked === "boolean" ? { locked: record.locked } : {}) }];
  };
  if (name === "applyTimelineEdits") {
    const edits = (args as { edits?: unknown }).edits;
    return Array.isArray(edits) ? edits.flatMap(edit => of(edit as { name?: unknown; args?: unknown })) : [];
  }
  if (name === "runTimelineCommand") {
    return of({ name: (args as { name?: unknown }).name, args: (args as { args?: unknown }).args });
  }
  return of({ name, args });
}

/** 已读到当前时间轴时，直接按轨道锁定状态拒绝 Agent 的解锁请求。 */
function assertUnlockDenied(current: Timeline, patches: readonly { trackId: string; locked?: boolean }[]) {
  const unlockIds = [...new Set(patches.filter(patch => patch.locked === false).map(patch => patch.trackId))];
  if (!unlockIds.length) return;
  const lockedIds = new Set(current.tracks.filter(track => track.locked === true).map(track => track.id));
  const denied = unlockIds.filter(trackId => lockedIds.has(trackId));
  if (!denied.length) return;
  throw Object.assign(new Error("该轨道已被用户锁定，Agent 不能解锁；请让用户在时间轴面板解锁后再继续"), {
    code: "AGENT_TRACK_UNLOCK_DENIED",
    data: { code: "AGENT_TRACK_UNLOCK_DENIED", trackIds: denied },
  });
}

/**
 * ACT: 轨道锁是人工干预手段，Agent 只能加锁不能解锁，想解锁必须由用户在面板操作。
 * 写前读当前时间轴校验，避免 Agent 绕过共享规则把用户锁定的轨道悄悄打开。
 */
async function assertAgentCannotUnlockTrack(
  cwd: string,
  timeline: TimelineContext | undefined,
  routeToHeadless: boolean,
  canvasPath: string,
  patches: readonly { trackId: string; locked?: boolean }[],
  signal: AbortSignal | undefined,
) {
  if (!patches.some(patch => patch.locked === false)) return;
  let current: Timeline | undefined;
  if (timeline?.canvasPath && !routeToHeadless) {
    const state = await timeline.call({ name: "getTimelineState", args: {} }, signal) as { timeline?: unknown } | undefined;
    current = state?.timeline && typeof state.timeline === "object" ? state.timeline as Timeline : undefined;
  } else if (canvasPath) {
    current = (await readHeadlessTimeline(cwd, canvasPath)).timeline;
  }
  if (current) assertUnlockDenied(current, patches);
}

/**
 * EDL / MLT 导出共用一份「取草稿或读盘 → 序列化 → 排他写入」的流程，
 * 与 OTIO/FCPXML 保持同样的画布过滤与 revision 语义，避免两份导出实现漂移。
 */
async function exportInterchangeDocument(input: {
  format: "edl" | "mlt";
  args: Record<string, unknown>;
  cwd: string;
  timeline: TimelineContext | undefined;
  routeToHeadless: boolean;
  grant: AgentTaskGrant | undefined;
  signal: AbortSignal | undefined;
}): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
  const requestedCanvasPath = headlessCanvasPathArg(input.args) || input.timeline?.canvasPath || "";
  if (!requestedCanvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
  let exportTimeline: Timeline;
  let documentRevision = "";
  let draftRevision: number | undefined;
  let source: "draft" | "headless" = "headless";
  if (input.timeline?.canvasPath && !input.routeToHeadless) {
    const state = await input.timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, input.signal) as
      { timeline?: unknown; documentRevision?: unknown; draftRevision?: unknown } | undefined;
    if (!state?.timeline || typeof state.timeline !== "object") throw new Error("时间轴面板没有返回可导出的草稿；请确认面板已打开");
    exportTimeline = state.timeline as Timeline;
    documentRevision = typeof state.documentRevision === "string" ? state.documentRevision : "";
    draftRevision = typeof state.draftRevision === "number" ? state.draftRevision : undefined;
    source = "draft";
  } else {
    assertHeadlessGrant(input.grant, requestedCanvasPath);
    const snapshot = await readHeadlessTimeline(input.cwd, requestedCanvasPath);
    exportTimeline = snapshot.timeline;
    documentRevision = snapshot.revision;
  }
  const safeName = (exportTimeline.name ?? exportTimeline.id ?? "timeline").replace(/[\\/:*?"<>|\s]+/g, "-").slice(0, 64) || "timeline";
  const relativePath = `assets/timeline/${safeName}-${Date.now()}-${randomUUID().slice(0, 8)}.${input.format}`;
  const edlExported = input.format === "edl" ? exportTimelineToEdl(exportTimeline, { canvasPath: requestedCanvasPath }) : undefined;
  const mltExported = input.format === "mlt" ? exportTimelineToMlt(exportTimeline, { canvasPath: requestedCanvasPath }) : undefined;
  const content = edlExported?.edl ?? mltExported?.xml ?? "";
  const warnings = edlExported?.warnings ?? mltExported?.warnings ?? [];
  const target = await resolveWorkspacePath(input.cwd, relativePath, true);
  await mkdir(dirname(target.path), { recursive: true });
  await writeAtomic(target.path, content, { exclusive: true, mode: 0o600 });
  const result = {
    path: relativePath,
    fileName: basename(relativePath),
    format: input.format,
    ...(edlExported ? { eventCount: edlExported.eventCount } : { clipCount: mltExported?.clipCount ?? 0 }),
    warnings,
    source,
    documentRevision,
    ...(draftRevision !== undefined ? { draftRevision } : {}),
  };
  return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
}

export function createTimelineTools(cwd: string, timeline?: TimelineContext, control?: AgentRunControl, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, grant?: AgentTaskGrant): ToolDefinition[] {
  // ACT: 告警回执参数保留以维持调用形状；当前工具路径不单独推送告警。
  void sendWarning;
  // ACT: 导出额度/操作/交付证据写根会话制作记录；子会话 sessionFile 只用于任务通知路由。
  const productionSessionFile = control?.sessionPath ? basename(control.sessionPath) : sessionFile;
  return operations.map(operation => ({
    name: operation.name,
    label: operation.label,
    description: operation.description,
    promptSnippet: "使用时间轴工具读取和编辑当前画布的时间轴，不要直接改写磁盘上的 timeline/canvases.json。",
    promptGuidelines: [
      "执行前先用 getTimeline 读取 timebase、轨道和片段；所有时间参数使用 tick，秒数乘以 timebase。",
      "落位结果不确定时先用 previewTimelineEdits 预览单条纯编辑的目标落点、受影响片段与位移，确认后再提交；预览只读，不落盘。",
      "时间轴面板打开时 getTimeline 读到的是面板同一份草稿（含用户未保存修改）；没有面板写权威时，getTimeline/previewTimelineEdits/suggestTimelineEdits/applyTimelineSuggestion/applyTimelineEdits/undoTimeline/redoTimeline/exportTimeline 必须显式传 canvasPath，由服务端用同一套编辑规则操作该画布的已保存版本，不要直接写 JSON。",
      "需要用户逐条确认的修改先用 suggestTimelineEdits 生成建议，用户确认后再用 applyTimelineSuggestion 提交；不建议直接改动的任务仍走 previewTimelineEdits/applyTimelineEdits。",
      "需要用户在面板上看到“正在检查哪里”时用 showTimeline 做只读高亮；它不改变选择、播放头，也不提交修改。",
      "所有工具都经过时间轴契约校验；失败时根据错误修正参数后重试，不要绕过校验直接写 JSON。若写入返回基线冲突，说明用户在读取后又保存过时间轴：先重新 getTimeline，再重新预览/提交。",
      "用户要求导出时先完成编辑并确认片段无误，再调用 exportTimeline；缺素材会报错，需要先 relinkClipAsset 或补充资产。",
      "exportTimeline 必须显式提交 targetRatio（用户确认的成片画幅，例如 16:9）；contract 也必须显式提交，不能省略；镜头按 shotId 覆盖，声音按实际媒体路径逐项进入可听音频轨，字幕按真实文字片段检查。缺失镜头先补生成，不能靠删减、合并或改口述消除。",
      "交付合同通过只代表结构与真实片段完整，不等于视觉验收；导出后仍要按实际视频抽帧核对人物、动作、字幕和产品，没有抽帧证据时写“未核验”。",
    ],
    parameters: z.toJSONSchema(operation.parameters, { io: "input", target: "draft-07" }),
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const args = operation.parameters.parse(params) as Record<string, unknown>;
      // ACT: 批量入口的工具 schema 只给紧凑的 name/args；执行前按共享注册表逐条校验并回写规范化命令，
      // 轨道锁、素材采用门与预览/提交都消费同一份通过校验的命令，任一条不合法在派发前整批拒绝。
      if (operation.name === "previewTimelineEdits" || operation.name === "applyTimelineEdits") {
        args.edits = validateTimelineEditCommands(headlessEditList(args));
        delete args.name;
        delete args.args;
      } else if (operation.name === "suggestTimelineEdits") {
        try {
          args.commands = validateTimelineEditCommands(editCommandList(args.commands));
        } catch (error) {
          throw new TimelineSuggestionError(`建议${error instanceof Error ? error.message : String(error)}`, "TIMELINE_SUGGESTION_INVALID");
        }
      }
      // ACT: 显式 canvasPath 与当前面板上下文不一致时，必须路由到无界面宿主，不能静默改当前画布。
      const requestedCanvasPath = headlessCanvasPathArg(args);
      // ACT: 画布路径先归一化再比较，避免 "./canvas/main.json" 被误判为另一张画布而绕过面板草稿。
      const routeToHeadless = !!requestedCanvasPath && (!timeline?.canvasPath || normalizeCanvasPath(requestedCanvasPath) !== normalizeCanvasPath(timeline.canvasPath));
      // ACT: 任何会落盘的入口（单条命令、批量、直接调用）都不能把用户锁定的轨道解锁；预览只读，不拦。
      const lockPatches = trackLockPatches(operation.name, args);
      const previewOnly = operation.name === "runTimelineCommand" && (args as { preview?: unknown }).preview === true;
      if (!previewOnly && lockPatches.some(patch => patch.locked === false)) {
        await assertAgentCannotUnlockTrack(cwd, timeline, routeToHeadless, requestedCanvasPath || timeline?.canvasPath || "", lockPatches, signal);
      }
      if (operation.name === "getTimeline") {
        signal?.throwIfAborted();
        if (!timeline?.canvasPath || routeToHeadless) {
          // ACT: 无界面路径：没有活动 Web 写权威或显式目标与面板不一致时，读取指定画布的已保存文档并标 source=headless。
          const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
          if (!requestedCanvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const snapshot = await readHeadlessTimeline(cwd, requestedCanvasPath);
          const result = {
            id: snapshot.timeline.id,
            name: snapshot.timeline.name,
            status: snapshot.status,
            issues: [],
            timebase: snapshot.timeline.timebase,
            fps: snapshot.timeline.fps,
            durationTicks: snapshot.timeline.duration?.ticks ?? 0,
            tracks: snapshot.timeline.tracks,
            source: "headless",
            draftRevision: 0,
            documentRevision: snapshot.revision,
            dirty: false,
            ...(snapshot.migration ? { migration: snapshot.migration } : {}),
          };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        // ACT: 面板打开时读取面板里的同一份草稿（含未保存修改与草稿版本）；面板未打开该画布时才读磁盘。
        type DraftState = {
          source?: unknown; timeline?: unknown; draftRevision?: unknown; documentRevision?: unknown;
          status?: unknown; issues?: unknown; dirty?: unknown; readOnly?: unknown;
          history?: unknown; lastTransaction?: unknown; draftSessionId?: unknown; agentSynced?: unknown;
          uiContext?: unknown;
        };
        let state: DraftState | undefined;
        try {
          state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as DraftState | undefined;
        } catch (error) {
          if (signal?.aborted) throw error;
          // ACT: 只有“执行端不可用/旧客户端不支持该命令”才允许回退磁盘；写冲突、待核对等错误必须抛出，
          // 不能静默读旧磁盘让 Agent 以为看到了当前草稿。
          const message = error instanceof Error ? error.message : String(error);
          const executorUnavailable = /没有可用的时间轴|时间轴操作等待超过上限|时间轴连接已断开|时间轴面板未打开|时间轴操作所属对话已结束|不支持|未知.*命令/.test(message);
          if (!executorUnavailable) throw error;
          state = undefined;
        }
        if (state && state.timeline && typeof state.timeline === "object") {
          const draftTimeline = state.timeline as Timeline;
          const documentRevision = typeof state.documentRevision === "string" ? state.documentRevision : "";
          const source = state.source === "draft" ? "draft" : "disk";
          // ACT: 本次读取/确认的整份文档 revision 作为后续写与导出的预期基线。
          noteTimelineRead(timeline, documentRevision, { absent: source === "draft" ? documentRevision === "" && state.status === "missing" : !documentRevision });
          const result = {
            id: draftTimeline.id,
            name: draftTimeline.name,
            status: state.status,
            issues: Array.isArray(state.issues) ? state.issues : [],
            timebase: draftTimeline.timebase,
            fps: draftTimeline.fps,
            durationTicks: draftTimeline.duration?.ticks ?? 0,
            tracks: draftTimeline.tracks,
            source,
            draftRevision: typeof state.draftRevision === "number" ? state.draftRevision : 0,
            ...(typeof state.draftSessionId === "string" ? { draftSessionId: state.draftSessionId } : {}),
            ...(typeof state.agentSynced === "boolean" ? { agentSynced: state.agentSynced } : {}),
            documentRevision,
            dirty: state.dirty === true,
            history: state.history,
            ...(state.lastTransaction ? { lastTransaction: state.lastTransaction } : {}),
            // ACT: 只透传面板给的视图快照；磁盘/无界面读取没有用户视图，不伪造空对象。
            ...(state.uiContext && typeof state.uiContext === "object" ? { uiContext: state.uiContext } : {}),
          };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        const snapshot = await readTimelineSnapshot(cwd, timeline.canvasPath);
        // ACT: 必须区分“整份文档不存在”（排他新建）与“文档存在但没有该画布条目”（整份文档 CAS 追加）；
        // 读取失败/损坏在上面已抛出，不会登记成缺失基线。
        noteTimelineRead(timeline, snapshot.revision, { absent: snapshot.status === "missing" && snapshot.revision === "" });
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
          source: "disk",
          draftRevision: 0,
          documentRevision: snapshot.revision,
          dirty: false,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "analyzeSilenceSuggestions" || operation.name === "analyzeSceneSuggestions") {
        const canvasPath = typeof args.canvasPath === "string" ? args.canvasPath : "";
        if (!canvasPath) throw new Error("analyzeSilenceSuggestions/analyzeSceneSuggestions 需要 canvasPath");
        if (grant) assertGrantAllowsPath(grant, "timelinePaths", canvasPath);
        const snapshot = await readHeadlessTimeline(cwd, canvasPath);
        const located = locateClip(snapshot.timeline, String(args.clipId));
        if (!located) throw new Error(`时间轴中找不到片段：${String(args.clipId)}`);
        const mediaPath = typeof args.mediaPath === "string" ? args.mediaPath : located.clip.assetRef.path;
        if (!mediaPath) throw new Error("片段没有素材路径；请显式提供 mediaPath");
        if (grant) assertGrantAllowsPath(grant, "workspacePaths", mediaPath);
        const common = {
          cwd,
          mediaPath,
          clip: located.clip,
          trackId: located.track.id,
          fps: snapshot.timeline.fps,
          signal,
        };
        const result = operation.name === "analyzeSilenceSuggestions"
          ? await silenceSuggestionsForClip({
            ...common,
            ...(typeof args.noiseDb === "number" ? { noiseDb: args.noiseDb } : {}),
            ...(typeof args.minSeconds === "number" ? { minSeconds: args.minSeconds } : {}),
          })
          : await sceneCutSuggestionsForClip({
            ...common,
            ...(typeof args.threshold === "number" ? { threshold: args.threshold } : {}),
          });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "getAudioWaveform") {
        let mediaPath: string | undefined = typeof args.mediaPath === "string" ? args.mediaPath : undefined;
        if (!mediaPath) {
          const canvasPath = typeof args.canvasPath === "string" ? args.canvasPath : "";
          const clipId = typeof args.clipId === "string" ? args.clipId : "";
          if (!canvasPath || !clipId) throw new Error("getAudioWaveform 需要 mediaPath，或 canvasPath + clipId");
          if (grant) assertGrantAllowsPath(grant, "timelinePaths", canvasPath);
          const snapshot = await readHeadlessTimeline(cwd, canvasPath);
          const located = locateClip(snapshot.timeline, clipId);
          if (!located) throw new Error(`时间轴中找不到片段：${clipId}`);
          mediaPath = located.clip.assetRef.path;
          if (!mediaPath) throw new Error("片段没有素材路径；请显式提供 mediaPath");
        }
        if (!mediaPath) throw new Error("getAudioWaveform 需要可读取的素材路径");
        if (grant) assertGrantAllowsPath(grant, "workspacePaths", mediaPath);
        const result = await readWaveform(cwd, mediaPath, typeof args.buckets === "number" ? args.buckets : 2000, signal);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "analyzeBeats") {
        signal?.throwIfAborted();
        const warnings: string[] = [];
        const directPeaks = Array.isArray(args.peaks) ? args.peaks as number[] : undefined;
        let peaks: number[];
        let peakRateHz = 0;
        let mediaPath: string | undefined;
        let durationSeconds: number | undefined;
        let clipId: string | undefined;
        let trackId: string | undefined;
        if (directPeaks) {
          peaks = directPeaks;
          peakRateHz = typeof args.sampleRateHz === "number" ? args.sampleRateHz : 0;
        } else {
          mediaPath = typeof args.mediaPath === "string" && args.mediaPath.trim() ? args.mediaPath.trim() : undefined;
          if (!mediaPath) {
            const canvasPath = typeof args.canvasPath === "string" ? args.canvasPath : "";
            clipId = typeof args.clipId === "string" ? args.clipId : undefined;
            if (!canvasPath || !clipId) throw new Error("analyzeBeats 需要 peaks、mediaPath，或 canvasPath + clipId");
            if (grant) assertGrantAllowsPath(grant, "timelinePaths", canvasPath);
            const snapshot = await readHeadlessTimeline(cwd, canvasPath);
            const located = locateClip(snapshot.timeline, clipId);
            if (!located) throw new Error(`时间轴中找不到片段：${clipId}`);
            trackId = located.track.id;
            mediaPath = located.clip.assetRef.path;
            if (!mediaPath) throw new Error("片段没有素材路径；请显式提供 mediaPath");
            if (located.clip.reverse === true) warnings.push("片段为倒放：节拍按源媒体时间给出，映射到时间轴需要按倒放方向换算");
            if (clipSpeed(located.clip) !== 1) warnings.push(`片段为 ${clipSpeed(located.clip)} 倍速：节拍按源媒体时间给出，映射到时间轴需要按速度换算`);
          }
          if (grant) assertGrantAllowsPath(grant, "workspacePaths", mediaPath);
          // ACT: 桶数按时长约 100 个峰值/秒选取，兼顾节拍精度与波形缓存体积；波形接口上限 20000 桶，长素材只能降精度并在 warnings 里说明。
          const media = await resolveWorkspacePath(cwd, mediaPath);
          const probe = await probeMedia(media.path, "audio", signal);
          const probedDuration = probe.duration ?? probe.audioStreams.find(stream => stream.duration)?.duration;
          const buckets = Math.min(20000, Math.max(1000, Math.round((probedDuration ?? 30) * 100)));
          const waveform = await readWaveform(cwd, mediaPath, buckets, signal);
          peaks = waveform.peaks;
          durationSeconds = waveform.durationSeconds;
          peakRateHz = waveform.durationSeconds > 0 ? waveform.buckets / waveform.durationSeconds : 0;
        }
        if (!(peakRateHz > 0)) throw new Error("峰值采样率无效：peaks 直传时 sampleRateHz 必须大于 0");
        const beats = detectBeatsFromPeaks(peaks, {
          sampleRateHz: peakRateHz,
          ...(typeof args.minBpm === "number" ? { minBpm: args.minBpm } : {}),
          ...(typeof args.maxBpm === "number" ? { maxBpm: args.maxBpm } : {}),
          ...(typeof args.sensitivity === "number" ? { sensitivity: args.sensitivity } : {}),
        });
        if (peakRateHz < 20) warnings.push(`峰值采样率只有 ${Math.round(peakRateHz * 10) / 10} 个/秒，BPM 精度有限；可提高波形桶数，或用 peaks 直传更高采样率`);
        if (!beats.bpm) {
          warnings.push("没有检测到稳定节拍：素材可能没有明显起音、节拍过弱，或实际速度在 60–200 BPM 之外；可提高 sensitivity 或放宽 minBpm/maxBpm 后重试");
        } else if (beats.confidence < 0.5) {
          warnings.push(`节拍置信度较低（${beats.confidence}）：先核对波形或试听，再按节拍切分`);
        }
        const result = {
          source: directPeaks ? "peaks" : "media",
          bpm: beats.bpm,
          beats: beats.beatsSeconds,
          confidence: beats.confidence,
          peakCount: peaks.length,
          peakRateHz: Math.round(peakRateHz * 100) / 100,
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(mediaPath ? { mediaPath } : {}),
          ...(clipId ? { clipId } : {}),
          ...(trackId ? { trackId } : {}),
          warnings,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "getTranscript") {
        const mediaPath = typeof args.mediaPath === "string" ? args.mediaPath : "";
        const transcriptCanvasPath = headlessCanvasPathArg(args);
        if (mediaPath && grant) assertGrantAllowsPath(grant, "workspacePaths", mediaPath);
        if (transcriptCanvasPath && grant) assertGrantAllowsPath(grant, "timelinePaths", transcriptCanvasPath);
        const result = await getTranscriptForMedia(cwd, mediaPath, {
          ...(transcriptCanvasPath ? { canvasPath: transcriptCanvasPath } : {}),
          ...(typeof args.providerId === "string" ? { providerId: args.providerId } : {}),
          ...(typeof args.language === "string" ? { language: args.language } : {}),
          signal,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "alignScriptToTranscript") {
        signal?.throwIfAborted();
        const script = typeof args.script === "string" ? args.script : "";
        const clipId = typeof args.clipId === "string" ? args.clipId : "";
        const explicitSegments = transcriptArgSegments(args);
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        let mediaPath = typeof args.mediaPath === "string" ? args.mediaPath : "";
        let meta: Record<string, unknown> = {};
        if (clipId) {
          const source = await readTimelineForAgentTool(cwd, timeline, routeToHeadless, requestedCanvasPath, signal, grant);
          const located = locateClip(source.timeline, clipId);
          if (!located) throw new Error(`时间轴中找不到片段：${clipId}`);
          if (!mediaPath) mediaPath = located.clip.assetRef.path ?? "";
          meta = { clipId, trackId: located.track.id, ...source.meta };
        } else if (requestedCanvasPath) {
          assertHeadlessGrant(grant, requestedCanvasPath);
          meta = { canvasPath: requestedCanvasPath };
        }
        if (mediaPath && grant) assertGrantAllowsPath(grant, "workspacePaths", mediaPath);
        const transcript = await resolveToolTranscript(cwd, args, explicitSegments, mediaPath, requestedCanvasPath, signal);
        const words = buildWordTimings(transcript.segments);
        const alignment = alignScriptWords(script, words);
        const result = {
          ...alignment,
          coveragePercent: Math.round(alignment.coverage * 10_000) / 100,
          wordCount: words.length,
          providerId: transcript.providerId,
          fallback: transcript.fallback,
          wordTimeBasis: transcript.providerId === timelineSubtitleProvider.id ? "timeline" : "source",
          ...(mediaPath ? { mediaPath } : {}),
          ...meta,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "suggestRoughCut") {
        signal?.throwIfAborted();
        const clipId = typeof args.clipId === "string" ? args.clipId : "";
        const script = typeof args.script === "string" ? args.script : "";
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        const source = await readTimelineForAgentTool(cwd, timeline, routeToHeadless, requestedCanvasPath, signal, grant);
        const located = locateClip(source.timeline, clipId);
        if (!located) throw new Error(`时间轴中找不到片段：${clipId}`);
        const mediaPath = located.clip.assetRef.path ?? "";
        if (!mediaPath) throw new Error("片段缺少素材路径（assetRef.path），无法确定源媒体时间，不能生成粗剪建议；请先 relinkClipAsset 或补充素材路径");
        if (grant) assertGrantAllowsPath(grant, "workspacePaths", mediaPath);
        const transcript = await resolveToolTranscript(cwd, args, transcriptArgSegments(args), mediaPath, requestedCanvasPath, signal);
        const words = buildWordTimings(transcript.segments);
        const wordTimeBasis = transcript.providerId === timelineSubtitleProvider.id ? "timeline" : "source";
        const plan = buildRoughCutPlan(source.timeline, clipId, words, {
          script,
          ...(typeof args.mergeGapSeconds === "number" ? { mergeGapSeconds: args.mergeGapSeconds } : {}),
          ...(typeof args.paddingSeconds === "number" ? { paddingSeconds: args.paddingSeconds } : {}),
          wordTimeBasis,
        });
        const result = {
          clipId,
          trackId: located.track.id,
          mediaPath,
          providerId: transcript.providerId,
          wordCount: words.length,
          wordTimeBasis,
          ...plan,
          ...source.meta,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "inspectReferenceProject") {
        const files = (args.files as string[]).map(file => file.trim()).filter(Boolean);
        if (grant) for (const file of files) assertGrantAllowsPath(grant, "workspacePaths", file);
        const result = await importReferenceProject({ cwd, files });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "showTimeline") {
        signal?.throwIfAborted();
        // ACT: 视图层只能投到活动面板；无面板或目标画布不是当前面板画布时明确报错，不回退读盘或伪造展示结果。
        if (!timeline?.canvasPath) {
          throw new Error("时间轴面板未打开，无法展示 Agent 视图；请先打开目标画布的时间轴面板后再试");
        }
        if (routeToHeadless) {
          throw new Error("目标画布未在当前时间轴面板打开，无法展示 Agent 视图；请先切换到该画布的时间轴面板");
        }
        const staged = await timeline.call({ name: "stageTimelineView", args }, signal);
        const result = {
          shown: true,
          source: "draft",
          ...(staged && typeof staged === "object" ? staged as Record<string, unknown> : {}),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "exportTimelineOtio") {
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (!requestedCanvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
        let exportTimeline: Timeline;
        let documentRevision = "";
        let draftRevision: number | undefined;
        let source: "draft" | "headless" = "headless";
        if (timeline?.canvasPath && !routeToHeadless) {
          const state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as { timeline?: unknown; documentRevision?: unknown; draftRevision?: unknown; source?: unknown } | undefined;
          if (!state?.timeline || typeof state.timeline !== "object") throw new Error("时间轴面板没有返回可导出的草稿；请确认面板已打开");
          exportTimeline = state.timeline as Timeline;
          documentRevision = typeof state.documentRevision === "string" ? state.documentRevision : "";
          draftRevision = typeof state.draftRevision === "number" ? state.draftRevision : undefined;
          source = "draft";
        } else {
          assertHeadlessGrant(grant, requestedCanvasPath);
          const snapshot = await readHeadlessTimeline(cwd, requestedCanvasPath);
          exportTimeline = snapshot.timeline;
          documentRevision = snapshot.revision;
        }
        const safeName = (exportTimeline.name ?? exportTimeline.id ?? "timeline").replace(/[\\/:*?"<>|\s]+/g, "-").slice(0, 64) || "timeline";
        // ACT: 文件名带随机后缀，避免同一毫秒内两次导出互相覆盖；相对媒体路径以该文件所在目录为基准。
        const relativePath = `assets/timeline/${safeName}-${Date.now()}-${randomUUID().slice(0, 8)}.otio`;
        // ACT: HTTP 与 Agent 必须得到同一份交换结果：按画布过滤并传入输出路径，媒体引用才能被下游正确解析。
        const exported = exportTimelineToOtio(exportTimeline, { canvasPath: requestedCanvasPath, otioFilePath: relativePath });
        const target = await resolveWorkspacePath(cwd, relativePath, true);
        await mkdir(dirname(target.path), { recursive: true });
        await writeAtomic(target.path, `${JSON.stringify(exported.otio, null, 2)}\n`, { exclusive: true, mode: 0o600 });
        const result = {
          path: relativePath,
          clipCount: exported.clipCount,
          markerCount: exported.markerCount,
          warnings: exported.warnings,
          source,
          documentRevision,
          ...(draftRevision !== undefined ? { draftRevision } : {}),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "exportTimelineFcpxml") {
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (!requestedCanvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
        let exportTimeline: Timeline;
        let documentRevision = "";
        let draftRevision: number | undefined;
        let source: "draft" | "headless" = "headless";
        if (timeline?.canvasPath && !routeToHeadless) {
          const state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as { timeline?: unknown; documentRevision?: unknown; draftRevision?: unknown; source?: unknown } | undefined;
          if (!state?.timeline || typeof state.timeline !== "object") throw new Error("时间轴面板没有返回可导出的草稿；请确认面板已打开");
          exportTimeline = state.timeline as Timeline;
          documentRevision = typeof state.documentRevision === "string" ? state.documentRevision : "";
          draftRevision = typeof state.draftRevision === "number" ? state.draftRevision : undefined;
          source = "draft";
        } else {
          assertHeadlessGrant(grant, requestedCanvasPath);
          const snapshot = await readHeadlessTimeline(cwd, requestedCanvasPath);
          exportTimeline = snapshot.timeline;
          documentRevision = snapshot.revision;
        }
        const safeName = (exportTimeline.name ?? exportTimeline.id ?? "timeline").replace(/[\\/:*?"<>|\s]+/g, "-").slice(0, 64) || "timeline";
        const relativePath = `assets/timeline/${safeName}-${Date.now()}-${randomUUID().slice(0, 8)}.fcpxml`;
        const exported = exportTimelineToFcpxml(exportTimeline, { canvasPath: requestedCanvasPath, fcpxmlPath: relativePath });
        const target = await resolveWorkspacePath(cwd, relativePath, true);
        await mkdir(dirname(target.path), { recursive: true });
        await writeAtomic(target.path, exported.xml, { exclusive: true, mode: 0o600 });
        const result = {
          path: relativePath,
          clipCount: exported.clipCount,
          warnings: exported.warnings,
          source,
          documentRevision,
          ...(draftRevision !== undefined ? { draftRevision } : {}),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "exportTimelineEdl" || operation.name === "exportTimelineMlt") {
        return await exportInterchangeDocument({
          format: operation.name === "exportTimelineEdl" ? "edl" : "mlt",
          args,
          cwd,
          timeline,
          routeToHeadless,
          grant,
          signal,
        });
      }
      if (operation.name === "importTimelineOtio") {
        signal?.throwIfAborted();
        const otioPath = typeof args.path === "string" ? args.path.trim() : "";
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (requestedCanvasPath) assertHeadlessGrant(grant, requestedCanvasPath);
        // ACT: 导入只解析，不写盘：整轴替换必须走用户确认的面板入口，避免 Agent 绕过草稿历史与 CAS。
        let document: unknown = args.otio;
        let source: "file" | "inline" = "inline";
        if (otioPath) {
          if (grant) assertGrantAllowsPath(grant, "workspacePaths", otioPath);
          const target = await resolveWorkspacePath(cwd, otioPath);
          const text = (await readFile(target.path)).toString("utf8");
          try {
            document = JSON.parse(text) as unknown;
          } catch {
            throw new Error("OTIO 文件不是合法 JSON，请确认文件未损坏后重试");
          }
          source = "file";
        }
        const parsed = parseOtioTimeline(document, otioPath ? { otioFilePath: otioPath } : {});
        const result = {
          source,
          ...(requestedCanvasPath ? { canvasPath: requestedCanvasPath } : {}),
          clipCount: parsed.clipCount,
          trackCount: parsed.trackCount,
          timebase: parsed.timeline.timebase,
          fps: parsed.timeline.fps,
          durationTicks: parsed.timeline.duration?.ticks ?? 0,
          timeline: parsed.timeline,
          warnings: parsed.warnings,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "importTimelineFcpxml") {
        signal?.throwIfAborted();
        const fcpxmlPath = typeof args.path === "string" ? args.path.trim() : "";
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (requestedCanvasPath) assertHeadlessGrant(grant, requestedCanvasPath);
        // ACT: 导入只解析，不写盘：整轴替换必须走用户确认的面板入口，避免 Agent 绕过草稿历史与 CAS。
        let xml = typeof args.xml === "string" ? args.xml : "";
        let source: "file" | "inline" = "inline";
        if (fcpxmlPath) {
          if (grant) assertGrantAllowsPath(grant, "workspacePaths", fcpxmlPath);
          const target = await resolveWorkspacePath(cwd, fcpxmlPath);
          xml = (await readFile(target.path)).toString("utf8");
          source = "file";
        }
        const parsed = parseFcpxmlTimeline(xml, fcpxmlPath ? { fcpxmlFilePath: fcpxmlPath } : {});
        let durationTicks = 0;
        for (const track of parsed.timeline.tracks) {
          for (const clip of track.clips) durationTicks = Math.max(durationTicks, clip.start.ticks + clip.duration.ticks);
        }
        const result = {
          source,
          ...(requestedCanvasPath ? { canvasPath: requestedCanvasPath } : {}),
          clipCount: parsed.clipCount,
          trackCount: parsed.trackCount,
          timebase: parsed.timeline.timebase,
          fps: parsed.timeline.fps,
          durationTicks,
          timeline: parsed.timeline,
          warnings: parsed.warnings,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "importTimelineEdl") {
        signal?.throwIfAborted();
        const edlPath = typeof args.path === "string" ? args.path.trim() : "";
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (requestedCanvasPath) assertHeadlessGrant(grant, requestedCanvasPath);
        // ACT: 导入只解析，不写盘：整轴替换必须走用户确认的面板入口，避免 Agent 绕过草稿历史与 CAS。
        let text = typeof args.text === "string" ? args.text : "";
        let source: "file" | "inline" = "inline";
        if (edlPath) {
          if (grant) assertGrantAllowsPath(grant, "workspacePaths", edlPath);
          const target = await resolveWorkspacePath(cwd, edlPath);
          text = (await readFile(target.path)).toString("utf8");
          source = "file";
        }
        const edlFps = args.fps as number | { numerator: number; denominator: number } | undefined;
        const parsed = parseEdlTimeline(text, {
          ...(edlFps !== undefined ? { fps: edlFps } : {}),
          ...(args.dropFrame === true ? { dropFrame: true } : {}),
        });
        let durationTicks = 0;
        for (const track of parsed.timeline.tracks) {
          for (const clip of track.clips) durationTicks = Math.max(durationTicks, clip.start.ticks + clip.duration.ticks);
        }
        const result = {
          source,
          ...(requestedCanvasPath ? { canvasPath: requestedCanvasPath } : {}),
          eventCount: parsed.eventCount,
          clipCount: parsed.eventCount,
          trackCount: parsed.timeline.tracks.length,
          timebase: parsed.timeline.timebase,
          fps: parsed.timeline.fps,
          durationTicks,
          timeline: parsed.timeline,
          warnings: parsed.warnings,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "importTimelineMlt") {
        signal?.throwIfAborted();
        const mltPath = typeof args.path === "string" ? args.path.trim() : "";
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (requestedCanvasPath) assertHeadlessGrant(grant, requestedCanvasPath);
        // ACT: 导入只解析，不写盘：整轴替换必须走用户确认的面板入口，避免 Agent 绕过草稿历史与 CAS。
        let xml = typeof args.xml === "string" ? args.xml : "";
        let source: "file" | "inline" = "inline";
        if (mltPath) {
          if (grant) assertGrantAllowsPath(grant, "workspacePaths", mltPath);
          const target = await resolveWorkspacePath(cwd, mltPath);
          xml = (await readFile(target.path)).toString("utf8");
          source = "file";
        }
        const parsed = parseMltTimeline(xml);
        let durationTicks = 0;
        for (const track of parsed.timeline.tracks) {
          for (const clip of track.clips) durationTicks = Math.max(durationTicks, clip.start.ticks + clip.duration.ticks);
        }
        const result = {
          source,
          ...(requestedCanvasPath ? { canvasPath: requestedCanvasPath } : {}),
          clipCount: parsed.clipCount,
          trackCount: parsed.trackCount,
          timebase: parsed.timeline.timebase,
          fps: parsed.timeline.fps,
          durationTicks,
          timeline: parsed.timeline,
          warnings: parsed.warnings,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "renderTimelineFrame") {
        const atTicks = Number(args.atTicks);
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (!requestedCanvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
        const targetRatio = typeof args.targetRatio === "string" ? args.targetRatio : undefined;
        const width = typeof args.width === "number" ? args.width : undefined;
        const height = typeof args.height === "number" ? args.height : undefined;
        if (timeline?.canvasPath && !routeToHeadless) {
          const state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as { timeline?: unknown; documentRevision?: unknown; draftRevision?: unknown } | undefined;
          if (!state?.timeline || typeof state.timeline !== "object") throw new Error("时间轴面板没有返回可渲染的草稿；请确认面板已打开");
          const rendered = await renderFrameViaService(cwd, state.timeline as Timeline, atTicks, {
            timelineRevision: typeof state.documentRevision === "string" ? state.documentRevision : "",
            canvasPath: requestedCanvasPath,
            ...(targetRatio ? { targetRatio } : {}),
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
            signal: signal ?? new AbortController().signal,
          });
          const result = { ...rendered, source: "draft", ...(typeof state.draftRevision === "number" ? { draftRevision: state.draftRevision } : {}) };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        assertHeadlessGrant(grant, requestedCanvasPath);
        const snapshot = await readHeadlessTimeline(cwd, requestedCanvasPath);
        const rendered = await renderFrameViaService(cwd, snapshot.timeline, atTicks, {
          timelineRevision: snapshot.revision,
          canvasPath: requestedCanvasPath,
          ...(targetRatio ? { targetRatio } : {}),
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          signal: signal ?? new AbortController().signal,
        });
        const result = { ...rendered, source: "headless" };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "listCommands") {
        const result = { commands: pureEditOperations.map(item => commandCatalogEntry(item.name)) };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "describeCommand") {
        const name = typeof args.name === "string" ? args.name : "";
        const entry = commandCatalogEntry(name);
        if (!entry) throw new Error(`未知时间轴命令：${name}；请先用 listCommands 查询`);
        return { content: [{ type: "text", text: JSON.stringify(entry) }], details: entry };
      }
      if (operation.name === "getClip") {
        const clipId = typeof args.clipId === "string" ? args.clipId : "";
        let sourceTimeline: Timeline;
        let meta: Record<string, unknown>;
        if (timeline?.canvasPath && !routeToHeadless) {
          const state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as
            { timeline?: unknown; source?: unknown; draftRevision?: unknown; documentRevision?: unknown; agentSynced?: unknown } | undefined;
          if (!state || !state.timeline || typeof state.timeline !== "object") throw new Error("当前面板没有可读取的时间轴草稿");
          sourceTimeline = state.timeline as Timeline;
          meta = { source: state.source === "draft" ? "draft" : "disk", draftRevision: state.draftRevision, documentRevision: state.documentRevision, agentSynced: state.agentSynced };
        } else {
          const requestedCanvasPath = headlessCanvasPathArg(args);
          if (!requestedCanvasPath) throw new Error("无界面读取片段需要显式 canvasPath；请打开时间轴面板或指定目标画布");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const snapshot = await readHeadlessTimeline(cwd, requestedCanvasPath);
          sourceTimeline = snapshot.timeline;
          meta = { source: "headless", draftRevision: 0, documentRevision: snapshot.revision, canvasPath: requestedCanvasPath };
        }
        const found = locateClip(sourceTimeline, clipId);
        if (!found) throw new Error(`片段不存在：${clipId}`);
        const result = { clip: found.clip, trackId: found.track.id, track: found.track, ...meta };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "listKeyframes" || operation.name === "checkSubtitles") {
        let sourceTimeline: Timeline;
        let meta: Record<string, unknown>;
        if (timeline?.canvasPath && !routeToHeadless) {
          const state = await timeline.call({ name: "getTimelineState", args: { trackAgentRead: true } }, signal) as
            { timeline?: unknown; source?: unknown; draftRevision?: unknown; documentRevision?: unknown; agentSynced?: unknown } | undefined;
          if (!state || !state.timeline || typeof state.timeline !== "object") throw new Error("当前面板没有可读取的时间轴草稿");
          sourceTimeline = state.timeline as Timeline;
          meta = { source: state.source === "draft" ? "draft" : "disk", draftRevision: state.draftRevision, documentRevision: state.documentRevision, agentSynced: state.agentSynced };
        } else {
          const requestedCanvasPath = headlessCanvasPathArg(args);
          if (!requestedCanvasPath) throw new Error("无界面读取需要显式 canvasPath；请打开时间轴面板或指定目标画布");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const snapshot = await readHeadlessTimeline(cwd, requestedCanvasPath);
          sourceTimeline = snapshot.timeline;
          meta = { source: "headless", draftRevision: 0, documentRevision: snapshot.revision, canvasPath: requestedCanvasPath };
        }
        if (operation.name === "listKeyframes") {
          const clipId = typeof args.clipId === "string" ? args.clipId : "";
          if (!locateClip(sourceTimeline, clipId)) throw new Error(`片段不存在：${clipId}`);
          const result = { clipId, curves: listClipKeyframes(sourceTimeline, clipId), ...meta };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        const issues = checkTimelineSubtitles(sourceTimeline, (args.options ?? {}) as Parameters<typeof checkTimelineSubtitles>[1]);
        const result = { issues, count: issues.length, ...meta };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "runTimelineCommand") {
        const name = typeof args.name === "string" ? args.name : "";
        const entry = timelineEditEntry(name);
        if (!entry) throw new Error(`未知纯编辑命令：${name}；请先用 listCommands 查询`);
        const commandArgs = entry.parameters.parse(args.args ?? {}) as Record<string, unknown>;
        // ACT: 单条入口同样逐条过素材采用门，不能借 runTimelineCommand 绕过 insertClip/relink 的采用检查。
        await assertAdoptedAssets(cwd, productionSessionFile, control, name, commandArgs);
        const edit = { name, args: commandArgs };
        if (args.preview === true) {
          if (timeline?.canvasPath && !routeToHeadless) {
            const preview = await timeline.call({ name: "previewTimelineEdits", args: { edits: [edit] } }, signal);
            return { content: [{ type: "text", text: JSON.stringify(preview ?? null) }], details: preview };
          }
          const requestedCanvasPath = headlessCanvasPathArg(args);
          if (!requestedCanvasPath) throw new Error("无界面预览需要显式 canvasPath；请打开时间轴面板或指定目标画布");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const preview = await previewHeadlessTimeline(cwd, requestedCanvasPath, [edit]);
          return { content: [{ type: "text", text: JSON.stringify(preview) }], details: preview };
        }
        const previewId = typeof args.previewId === "string" ? args.previewId : "";
        if (timeline?.canvasPath && !routeToHeadless) {
          const applied = await timeline.call({ name: "applyTimelineEdits", args: { edits: [edit], ...(previewId ? { previewId } : {}) } }, signal);
          return { content: [{ type: "text", text: JSON.stringify(applied ?? null) }], details: applied };
        }
        const requestedCanvasPath = headlessCanvasPathArg(args);
        if (!requestedCanvasPath) throw new Error("无界面执行需要显式 canvasPath；请打开时间轴面板或指定目标画布");
        assertHeadlessGrant(grant, requestedCanvasPath);
        const applied = await applyHeadlessTimeline(cwd, requestedCanvasPath, [edit], {
          ...(previewId ? { previewId } : {}),
        });
        return { content: [{ type: "text", text: JSON.stringify(applied) }], details: applied };
      }
      if (operation.name === "previewTimelineEdits") {
        signal?.throwIfAborted();
        if (!timeline?.canvasPath || routeToHeadless) {
          const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
          if (!requestedCanvasPath) throw new Error("无法确定当前画布的时间轴；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const preview = await previewHeadlessTimeline(cwd, requestedCanvasPath, headlessEditList(args));
          return { content: [{ type: "text", text: JSON.stringify(preview) }], details: preview };
        }
        // ACT: 单条/整批共用同一预览入口；返回 previewId 用于提交同一份结果。
        const preview = await timeline.call({ name: "previewTimelineEdits", args: args as Record<string, unknown> }, signal);
        return { content: [{ type: "text", text: JSON.stringify(preview ?? null) }], details: preview };
      }
      if (operation.name === "suggestTimelineEdits") {
        signal?.throwIfAborted();
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (!requestedCanvasPath) throw new Error("无法确定建议针对的画布；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
        const panel = timeline?.canvasPath && !routeToHeadless ? timeline : undefined;
        if (!panel) assertHeadlessGrant(grant, requestedCanvasPath);
        const context = panel
          ? await readPanelTimelineContext(panel, requestedCanvasPath, signal)
          : await readDiskTimelineContext(cwd, requestedCanvasPath);
        const suggestion = createTimelineSuggestion(context, {
          commands: editCommandList(args.commands),
          title: typeof args.title === "string" ? args.title : "",
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
        });
        // ACT: 建议在生成阶段就复核轨道锁与可落地性：用户复核前先保证这份建议之后真的能提交。
        assertUnlockDenied(context.timeline, trackLockPatches("applyTimelineEdits", { edits: suggestion.commands }));
        // ACT: 预览仍由既有入口计算：提交时应用同一份结果，新增片段 id 与用户看到的预览一致。
        const staged: Record<string, unknown> | undefined = panel
          ? await panel.call({ name: "previewTimelineEdits", args: { edits: suggestion.commands } }, signal) as Record<string, unknown> | undefined
          : { ...(await previewHeadlessTimeline(cwd, requestedCanvasPath, suggestion.commands)) };
        if (!staged || typeof staged.previewId !== "string") throw new Error("没有拿到可提交的预览；本次没有生成建议");
        if (staged.ok === false) {
          const error = staged.error as { message?: unknown } | undefined;
          throw new TimelineSuggestionError(
            typeof error?.message === "string" ? error.message : "建议无法应用到当前时间轴，请调整命令后重试",
            "TIMELINE_SUGGESTION_INVALID",
          );
        }
        registerTimelineSuggestion(suggestion, staged.previewId, context.source);
        if (panel) {
          // ACT: 面板存在时把建议与预览差异推到复核列表；推送失败不影响工具返回，建议仍可通过 applyTimelineSuggestion 提交。
          const diff = {
            changes: Array.isArray(staged.changes) ? staged.changes : [],
            durationDeltaTicks: typeof staged.durationDeltaTicks === "number" ? staged.durationDeltaTicks : 0,
            affectedClipIds: Array.isArray(staged.affectedClipIds) ? staged.affectedClipIds : [],
            affectedTrackIds: Array.isArray(staged.affectedTrackIds) ? staged.affectedTrackIds : [],
          };
          try {
            await panel.call({ name: "stageTimelineSuggestion", args: { suggestion, previewId: staged.previewId, diff } }, signal);
          } catch (error) {
            if (signal?.aborted) throw error;
            console.warn("[agent] 建议已生成，但推送到时间轴面板复核列表失败：", error);
          }
        }
        const result = { suggestionId: suggestion.id, suggestion, source: context.source, ...staged };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "applyTimelineSuggestion") {
        signal?.throwIfAborted();
        const suggestionId = typeof args.suggestionId === "string" ? args.suggestionId.trim() : "";
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (!requestedCanvasPath) throw new Error("无法确定建议针对的画布；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
        const panel = timeline?.canvasPath && !routeToHeadless ? timeline : undefined;
        if (!panel) assertHeadlessGrant(grant, requestedCanvasPath);
        const context = panel
          ? await readPanelTimelineContext(panel, requestedCanvasPath, signal)
          : await readDiskTimelineContext(cwd, requestedCanvasPath);
        const resolved = resolveTimelineSuggestion(context, suggestionId);
        const commands = resolved.suggestion.commands;
        // ACT: 建议同样受轨道锁与素材采用门约束，不能借建议入口绕过人工锁定或未采用的素材。
        assertUnlockDenied(context.timeline, trackLockPatches("applyTimelineEdits", { edits: commands }));
        await assertAdoptedAssets(cwd, productionSessionFile, control, "applyTimelineEdits", { edits: commands });
        if (panel) {
          let applied: Record<string, unknown> | undefined;
          try {
            applied = await panel.call({ name: "applyTimelineEdits", args: { edits: commands, previewId: resolved.previewId } }, signal) as Record<string, unknown> | undefined;
          } catch (error) {
            // ACT: 面板提交入口已取出暂存预览，失败后重试同一建议没有意义，直接作废。
            discardTimelineSuggestion(suggestionId);
            throw error;
          }
          markTimelineSuggestionApplied(suggestionId);
          const result = { ...(applied ?? {}), suggestionId, previewId: resolved.previewId };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        let applied: Awaited<ReturnType<typeof applyHeadlessTimeline>>;
        try {
          applied = await applyHeadlessTimeline(cwd, requestedCanvasPath, commands, { previewId: resolved.previewId });
        } catch (error) {
          // ACT: 预览已被提交入口消耗或基线已被改动，同一条建议重试没有意义，直接作废。
          discardTimelineSuggestion(suggestionId);
          throw error;
        }
        markTimelineSuggestionApplied(suggestionId);
        const result = { ...applied, suggestionId, previewId: resolved.previewId };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      if (operation.name === "exportTimeline") {
        if (hasPendingAgentInput(control)) throw Object.assign(new Error("检测到尚未处理的最新用户输入；本次导出没有执行。请先读取并评估新输入，确认成片要求后再重新导出。"), { code: "AGENT_NEW_INPUT_PENDING" });
        const requestedExportCanvasPath = headlessCanvasPathArg(args);
        const resolvedExportCanvasPath = requestedExportCanvasPath || timeline?.canvasPath || "";
        if (!resolvedExportCanvasPath) throw new Error("无法确定要导出的画布；请打开时间轴面板，或在无界面调用时显式提供 canvasPath");
        // ACT: 无界面/非当前画布导出只读磁盘快照，仍要求调用方在授权范围内指定画布。
        if (!timeline?.canvasPath || resolvedExportCanvasPath !== timeline.canvasPath) assertHeadlessGrant(grant, resolvedExportCanvasPath);
        // ACT: 无人值守必须显式提交目标画幅；不能先导出再靠推断补证，否则真实成片与“已证明比例”之间没有可追溯契约。
        if (control?.unattended === true && !("targetRatio" in args && typeof (args as { targetRatio?: unknown }).targetRatio === "string" && (args as { targetRatio: string }).targetRatio.trim())) {
          throw Object.assign(new Error("无人值守导出必须显式提交 targetRatio（例如 16:9）；本次没有导出，也没有重新付费生成。请按用户确认的画幅重新调用 exportTimeline。"), { code: "AGENT_UNATTENDED_TARGET_RATIO_MISSING" });
        }
        // ACT: 无人值守不得为了过检移除文字/字幕；这是有损降级，必须保留真实原因并以未完成结束。
        if (control?.unattended === true && (args as { allowTextUnavailable?: boolean }).allowTextUnavailable) {
          throw Object.assign(new Error("无人值守不允许移除文字或字幕后导出；请先补齐可渲染字幕，或结束为无人值守未完成。"), { code: "AGENT_UNATTENDED_INCOMPLETE" });
        }

        const exportCanvasPath = resolvedExportCanvasPath;
        const delivery = (args as { contract: z.output<typeof deliveryContractSchema> }).contract;
        const ratio = (args as { targetRatio?: string }).targetRatio;
        // ACT: 导出前先把面板草稿落定，并把“确认过的整份文档 revision”作为唯一导出快照。
        // 最近一次读取/写入后磁盘又变化过，说明期间有人改过工程：拒绝导出并要求重新读取确认。
        let sourceRevision = "";
        if (timeline?.canvasPath && exportCanvasPath === timeline.canvasPath) {
          // ACT: 导出前先落定面板草稿，并要求 Agent 看到的草稿仍是当前草稿：期间有人工编辑时先重新读取确认。
          // 只比较磁盘 revision 会漏掉用户未保存的修改，因此用桥接返回的 agentSynced 判断。
          let state: { documentRevision?: unknown; agentSynced?: unknown; source?: unknown } | undefined;
          try {
            state = await timeline.call({ name: "getTimelineState", args: { flush: true, requireAgentSync: true } }, signal) as { documentRevision?: unknown; agentSynced?: unknown; source?: unknown } | undefined;
          } catch (error) {
            if (signal?.aborted) throw error;
            throw Object.assign(new Error(`时间轴草稿落盘失败，本次没有导出：${error instanceof Error ? error.message : String(error)}`), {
              code: "EXPORT_TIMELINE_SAVE_FAILED",
            });
          }
          sourceRevision = typeof state?.documentRevision === "string" ? state.documentRevision : "";
          if (!sourceRevision) throw Object.assign(new Error("当前画布还没有已保存的时间轴快照，本次没有导出"), { status: 409, code: "TIMELINE_SNAPSHOT_INVALID" });
          if (state?.source === "draft" && state.agentSynced !== true) {
            throw Object.assign(new Error("时间轴在 Agent 上次读取/确认后已被修改（可能来自人工编辑），本次没有导出；请重新读取当前时间轴、确认要导出的版本后再导出"), {
              status: 409, code: "EXPORT_TIMELINE_CHANGED",
              data: { code: "EXPORT_TIMELINE_CHANGED", reason: "agent-draft-out-of-sync" },
            });
          }
          // ACT: 面板不在该画布时读磁盘；仍要求与最近一次读取/写入确认的 revision 一致，避免导出别人刚改过的版本。
          if (state?.source !== "draft") {
            const lastRead = timelineReadRevision(timeline);
            if (lastRead && lastRead !== absentFileRevision && lastRead !== sourceRevision) {
              throw Object.assign(new Error("时间轴在最近一次读取后已被修改，本次没有导出；请重新读取该画布的时间轴并确认版本后再导出"), {
                status: 409, code: "EXPORT_TIMELINE_CHANGED",
                data: { code: "EXPORT_TIMELINE_CHANGED", reason: "disk-revision-changed", expectedRevision: lastRead, currentRevision: sourceRevision },
              });
            }
          }
          // ACT: 落定后的 revision 成为新的读取基线，供后续导出/编辑复用。
          noteTimelineRead(timeline, sourceRevision);
        } else {
          sourceRevision = await readTimelineSnapshot(cwd, exportCanvasPath).then(snapshot => snapshot.revision).catch(() => "");
          if (!sourceRevision) throw Object.assign(new Error("目标画布还没有可导出的时间轴快照，本次没有导出"), { status: 409, code: "TIMELINE_SNAPSHOT_INVALID" });
        }
        // ACT: 导出也是付费/不可逆操作：提交前预生成 exportTaskId 并写入操作身份（含源 revision 与交付合同快照），
        // 恢复对账按精确 id 匹配，同画布近时两次导出不会串单。
        const exportTaskId = crypto.randomUUID();
        // ACT: 以 exportTaskId 派生稳定 opId，先原子预留导出尝试与本分支成片内容名额；
        // 名额不足直接抛 409 中止（零导出），预留与下面的操作/导出任务建单共用同一 opId。
        const exportScope = { goal: control?.goal, canvasId: control?.canvasId, branchId: control?.branchId };
        const capacityOpId = createHash("sha256").update(`export\u0000${productionSessionFile ?? ""}\u0000${exportTaskId}`).digest("hex").slice(0, 24);
        if (productionSessionFile) {
          await reserveProductionCapacity(cwd, productionSessionFile, {
            opId: capacityOpId, kind: "export", candidates: 1,
            ...(control?.branchId ? { branchId: control.branchId } : {}),
            scope: exportScope,
          });
        }
        let operationId: string | undefined;
        if (productionSessionFile) {
          try {
            operationId = await beginExportOperation(cwd, productionSessionFile, {
              canvasPath: exportCanvasPath,
              timelineRevision: sourceRevision,
              ...(ratio ? { targetRatio: ratio } : {}),
              delivery,
              origin: "tool",
              exportTaskId,
              opId: capacityOpId,
              ...(control?.branchId ? { branchId: control.branchId } : {}),
              scope: exportScope,
            });
          } catch (error) {
            // ACT: 制作身份落盘失败必须在真正导出前中止，本次没有导出；释放预留，不能只 warning 后继续。
            await resolveProductionCapacity(cwd, productionSessionFile, {
              opId: capacityOpId, outcome: "notExecuted", reason: "export:operationWriteFailed",
            }).catch(resolveError => console.warn("[agent] 释放导出预留失败：", resolveError));
            throw Object.assign(new Error(`制作记录写入失败（导出登记）：${error instanceof Error ? error.message : String(error)}。本次没有导出，不能继续。`), {
              code: "AGENT_PRODUCTION_OPERATION_WRITE_FAILED",
            });
          }
        }
        let result: Awaited<ReturnType<typeof exportTimelineViaService>>;
        try {
          result = await exportTimelineViaService(cwd, signal, {
            allowTextUnavailable: (args as { allowTextUnavailable?: boolean }).allowTextUnavailable,
            canvasPath: exportCanvasPath,
            targetRatio: ratio,
            delivery,
            agentExport: true,
            exportTaskId,
            expectedTimelineRevision: sourceRevision,
            ...(typeof (args as { rangeStartTicks?: unknown }).rangeStartTicks === "number" ? { rangeStartTicks: (args as { rangeStartTicks: number }).rangeStartTicks } : {}),
            ...(typeof (args as { rangeEndTicks?: unknown }).rangeEndTicks === "number" ? { rangeEndTicks: (args as { rangeEndTicks: number }).rangeEndTicks } : {}),
          });
        } catch (error) {
          if (productionSessionFile) {
            await completeExportOperation(cwd, productionSessionFile, operationId ?? "", "failed", { error: error instanceof Error ? error.message : String(error) }).catch(() => {});
            await recordProductionGap(cwd, productionSessionFile, { reason: "exportFailed", slot: exportCanvasPath, detail: error instanceof Error ? error.message.slice(0, 1000) : String(error) }).catch(() => {});
            // ACT: 崩溃/失败后先按原 exportTaskId 查导出任务：已建单说明尝试已发出（保留尝试、释放内容名额），
            // 完全没建单才是明确未执行（尝试一并释放）。
            let attempted = false;
            try { attempted = Boolean(getExportTask(exportTaskId, cwd)); } catch { attempted = false; }
            await resolveProductionCapacity(cwd, productionSessionFile, {
              opId: capacityOpId,
              outcome: attempted ? "noArtifact" : "notExecuted",
              reason: `export:${attempted ? "noArtifact" : "notExecuted"}`,
            }).catch(resolveError => console.warn("[agent] 结算导出预留失败：", resolveError));
          }
          throw error;
        }
        // ACT: 导出成功后立即持久化导出版本（含真实宽高/时长、源 revision、合同与来源完整性）；
        // 同一 outputPath + revision 只记一次；重启后可直接按该版本补做验收，不再要求重新导出。
        let probe: Awaited<ReturnType<typeof probeVideo>> | undefined;
        try { probe = await probeVideo(isAbsolute(result.outputPath) ? result.outputPath : join(cwd, result.outputPath), signal); }
        catch { probe = undefined; }
        if (productionSessionFile) {
          const visualClipCount = typeof result.visualClipCount === "number" ? result.visualClipCount : undefined;
          const composition = (result as { composition?: { sequence?: { nodeId?: unknown }[] } }).composition;
          const compositionNodeCount = Array.isArray(composition?.sequence)
            ? composition.sequence.filter(item => item && typeof item.nodeId === "string" && item.nodeId).length
            : undefined;
          const sourceIdentityMissing = (result as { sourceIdentityMissing?: { clipId: string; shotId?: string; path?: string; reason?: string }[] }).sourceIdentityMissing;
          try {
            await completeExportOperation(cwd, productionSessionFile, operationId ?? "", "succeeded", {
              exportTaskId: result.exportTaskId,
              outputPath: result.outputPath,
              timelineRevision: result.timelineRevision,
            });
            await recordExportVersion(cwd, productionSessionFile, {
              outputPath: result.outputPath,
              timelineRevision: result.timelineRevision,
              timelineCanvasPath: exportCanvasPath,
              ...(control?.branchId ? { branchId: control.branchId } : {}),
              ...(result.targetRatio ? { targetRatio: result.targetRatio } : {}),
              ...(probe?.valid && probe.width && probe.height ? { width: probe.width, height: probe.height } : {}),
              ...(typeof result.durationSeconds === "number" ? { durationSeconds: result.durationSeconds } : probe?.duration ? { durationSeconds: probe.duration } : {}),
              ...(typeof result.hasAudio === "boolean" ? { hasAudio: result.hasAudio } : {}),
              ...(result.decodeVerified === true ? { decodeVerified: true } : {}),
              ...(result.rangeStartTicks !== undefined ? { rangeStartTicks: result.rangeStartTicks } : {}),
              ...(result.rangeEndTicks !== undefined ? { rangeEndTicks: result.rangeEndTicks } : {}),
              delivery,
              exportTaskId: result.exportTaskId,
              ...(visualClipCount !== undefined || compositionNodeCount !== undefined || sourceIdentityMissing?.length
                ? { sourceIntegrity: { ...(visualClipCount !== undefined ? { visualClipCount } : {}), ...(compositionNodeCount !== undefined ? { compositionNodeCount } : {}), ...(sourceIdentityMissing?.length ? { sourceIdentityMissing } : {}) } }
                : {}),
              ...(result.reviewPath ? { reviewPath: result.reviewPath } : {}),
              ...(result.warnings?.length ? { warnings: result.warnings } : {}),
              ...(typeof result.assetPath !== "undefined" ? { assetPath: result.assetPath } : {}),
              scope: { goal: control?.goal, canvasId: control?.canvasId, branchId: control?.branchId, ...(control?.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}) },
            });
          } catch (error) {
            // ACT: 导出已经发生，但操作/导出版本没落盘；不能把本次当成“已登记成功”，交给调用方按 exportTaskId 对账。
            await recordProductionGap(cwd, productionSessionFile, {
              reason: "exportWritebackFailed", slot: exportCanvasPath,
              detail: `导出任务 ${result.exportTaskId} 已完成，但制作记录写入失败：${error instanceof Error ? error.message : String(error)}`.slice(0, 1000),
            }).catch(gapError => console.warn("[agent] 写入导出回写失败 gap 失败：", gapError));
            throw Object.assign(new Error(`导出已完成，但制作记录写入失败（${error instanceof Error ? error.message : String(error)}）；请按导出任务 ${result.exportTaskId} 对账，不要重新导出`), {
              code: "AGENT_PRODUCTION_EXPORT_WRITE_FAILED",
              data: { outputPath: result.outputPath, exportTaskId: result.exportTaskId },
            });
          }
          // ACT: 导出成功后按真实文件 hash 结算预留：新内容转为内容版本；hash 读不到时仍结算名额（按已登记导出版本计数）。
          const exportedFile = isAbsolute(result.outputPath) ? result.outputPath : join(cwd, result.outputPath);
          const exportedHash = await fileContentHash(exportedFile).catch(() => undefined);
          await resolveProductionCapacity(cwd, productionSessionFile, {
            opId: capacityOpId,
            outcome: "content",
            ...(exportedHash ? { contentHashes: [exportedHash] } : {}),
            reason: "export:content",
          }).catch(error => console.warn("[agent] 结算导出预留失败：", error));
        }
        if (control?.branchId) {
          const branch = control.alternatives.find(item => item.id === control.branchId);
          if (branch) {
            branch.status = "exported";
            branch.outputPath = result.outputPath;
          }
        }
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      // ACT: 时间轴采用门：制作记录里的候选必须已通过独立审查或按 10 轮上限正式选中；
      // 槽已有 adopted 候选时拒绝 pending/failed 版本，并给出可操作提示。外部资产（不在制作记录里）不受影响。
      // ACT: 批量入口在 Web 侧一次提交，采用门必须在服务端下发前逐条过；任一 insert/relink 未采用则整批拒绝、零写盘。
      await assertAdoptedAssets(cwd, productionSessionFile, control, operation.name, args);
      // ACT: 没有活动 Web 写权威时走无界面宿主：同一共享规则、授权、迁移备份和 CAS；面板打开时仍由 Web 草稿执行。
      if (!timeline || routeToHeadless) {
        const requestedCanvasPath = headlessCanvasPathArg(args) || timeline?.canvasPath || "";
        if (operation.name === "undoTimeline") {
          if (!requestedCanvasPath) throw new Error("无界面撤销需要显式 canvasPath；请打开时间轴面板或指定目标画布");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const transactionId = typeof args.transactionId === "string" ? args.transactionId : "";
          if (!transactionId) throw new Error("无界面撤销必须提供自己的 transactionId；不会默认撤销其他执行者的人工编辑");
          const undone = await undoHeadlessTransaction(cwd, requestedCanvasPath, transactionId);
          return { content: [{ type: "text", text: JSON.stringify({ undone: true, ...undone }) }], details: { undone: true, ...undone } };
        }
        if (operation.name === "redoTimeline") {
          if (!requestedCanvasPath) throw new Error("无界面重做需要显式 canvasPath；请打开时间轴面板或指定目标画布");
          assertHeadlessGrant(grant, requestedCanvasPath);
          const transactionId = typeof args.transactionId === "string" ? args.transactionId : "";
          const redone = await redoHeadlessTransaction(cwd, requestedCanvasPath, transactionId || undefined);
          return { content: [{ type: "text", text: JSON.stringify({ redone: true, ...redone }) }], details: { redone: true, ...redone } };
        }
        if (operation.name !== "applyTimelineEdits") {
          throw new Error("无界面编辑只支持 applyTimelineEdits 批量入口；单条命令请打开时间轴面板后重试");
        }
        if (!requestedCanvasPath) throw new Error("无界面编辑需要显式 canvasPath；请打开时间轴面板或指定目标画布");
        assertHeadlessGrant(grant, requestedCanvasPath);
        const applied = await applyHeadlessTimeline(cwd, requestedCanvasPath, headlessEditList(args), {
          ...(typeof args.previewId === "string" ? { previewId: args.previewId } : {}),
        });
        return { content: [{ type: "text", text: JSON.stringify(applied) }], details: applied };
      }
      const result = await timeline.call({ name: operation.name, args }, signal);
      return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: result };
    },
  }));
}
