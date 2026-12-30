import { z } from "zod";
import { chainMethods, queryMethods, runMethods } from "@easyvideogen/ffmpeg/remote";
import { parseMeasuredLoudness, parseSceneTimes, parseSilence } from "./analysis";
import type { ToolPlugin } from "@easyvideogen/tools-scaffold/runtime";

const configSchema = z.strictObject({});
const probeSchema = z.strictObject({
  path: z.string().min(1).describe("工作区媒体文件，相对路径或工作区内的绝对路径"),
  options: z.array(z.string()).optional().describe("原生 ffprobe 选项，按参数数组原样传递"),
});
const processSchema = z.strictObject({
  options: z.strictObject({
    source: z.string().optional(),
    cwd: z.string().optional(),
    niceness: z.number().optional(),
    priority: z.number().optional(),
    stdoutLines: z.number().optional(),
    timeout: z.number().optional(),
  }).optional().describe("原生 fluent 构造选项；不设置固定超时"),
  steps: z.array(z.strictObject({
    method: z.enum(chainMethods),
    args: z.array(z.json()),
    undefinedArgs: z.array(z.number().int().nonnegative()).optional().describe("需要传 undefined 的参数位置，其他参数保持原值"),
  })).default([]).describe("按 fluent-ffmpeg 顺序配置，方法及其别名沿用宿主；选项、滤镜和文件序列原样传递"),
  operation: z.strictObject({
    method: z.enum([...runMethods, ...queryMethods]),
    args: z.array(z.json()),
    undefinedArgs: z.array(z.number().int().nonnegative()).optional(),
  }).default({ method: "run", args: [] }).describe("最后执行的方法，默认 run；也可 save、screenshots、concat 或查询编码器、格式、滤镜等"),
});

const silenceSchema = z.strictObject({
  path: z.string().min(1).describe("工作区音频/视频文件"),
  noiseDb: z.number().min(-80).max(-5).default(-35).describe("低于该分贝视为静音，默认 -35dB"),
  minSeconds: z.number().min(0.1).max(60).default(0.5).describe("最短静音区间，默认 0.5s"),
});
const scenesSchema = z.strictObject({
  path: z.string().min(1).describe("工作区视频文件"),
  threshold: z.number().min(0.01).max(0.9).default(0.3).describe("场景变化阈值，越大切换越少，默认 0.3"),
});
const loudnessSchema = z.strictObject({ path: z.string().min(1).describe("工作区音频/视频文件") });

const extractFramesSchema = z.strictObject({
  path: z.string().min(1).describe("工作区视频文件，相对路径"),
  times: z.array(z.number().min(0)).min(1).max(12).describe("按秒计的取帧时间点，每个时间点输出一张 PNG"),
  outputDirectory: z.string().min(1).describe("输出目录，工作区相对路径，必须已存在"),
  prefix: z.string().trim().min(1).max(64).refine(value => !/[\\/]/.test(value), "前缀不能包含路径分隔符").default("frame").describe("输出文件名前缀，文件名为 <prefix>_<序号>.png"),
});

const plugin: ToolPlugin = {
  validateConfig: config => configSchema.parse(config),
  createTools(context) {
    async function runChain(request: z.infer<typeof processSchema>, signal?: AbortSignal) {
      let details: unknown;
      let error: Error | undefined;
      let filenames: unknown;
      // ACT: 宿主在 Worker 中执行 JSON 调用，不在工具层重写参数、输出位置或原生执行规则。
      await context.executeFfmpeg({
        directory: context.cwd,
        requestId: crypto.randomUUID(),
        options: request.options ?? {},
        calls: request.steps,
        operation: request.operation,
      }, event => {
        if (event.event === "error") {
          const failure = event.args[0] as { message?: string };
          error = Object.assign(new Error(failure.message ?? "FFmpeg 执行失败"), failure);
        } else if (event.event === "result") details = event.args[0];
        else if (event.event === "filenames") filenames = event.args[0];
        else if (event.event === "end") details = { stdout: event.args[0], stderr: event.args[1], ...(filenames ? { filenames } : {}) };
      }, signal ?? new AbortController().signal);
      signal?.throwIfAborted();
      if (error) throw error;
      return details;
    }

    /** 运行只读分析滤镜：输出到 null，解析 FFmpeg stderr；不写工作区文件。 */
    async function analyze(path: string, args: string[], signal?: AbortSignal) {
      signal?.throwIfAborted();
      const factory = await context.ffmpeg(signal);
      return new Promise<string>((resolve, reject) => {
        let stderr = "";
        let settled = false;
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", abort);
          if (error) reject(signal?.aborted ? signal.reason : error);
          else resolve(stderr);
        };
        const command = factory().input(path)
          .outputOptions([...args, "-f", "null"])
          .output("-")
          .on("stderr", line => { stderr += `${line}\n`; })
          .on("error", (_error, _stdout, _stderr) => finish(_error))
          .on("end", () => finish());
        const abort = () => command.kill("SIGKILL");
        signal?.addEventListener("abort", abort, { once: true });
        command.run();
        if (signal?.aborted) abort();
      });
    }

    async function execute(request: z.infer<typeof processSchema>, signal?: AbortSignal) {
      const details = await runChain(request, signal);
      return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
    }

    return [{
      name: "ffprobe",
      label: "查询媒体信息",
      description: "使用本机 FFprobe 读取工作区媒体的格式、时长、尺寸、帧率和音轨等信息，支持原生探测选项。",
      parameters: z.toJSONSchema(probeSchema, { io: "input", target: "draft-07" }),
      execute(_id, params, signal) {
        const { path, options } = probeSchema.parse(params);
        return execute({ steps: [{ method: "input", args: [path] }], operation: { method: "ffprobe", args: options ? [options] : [] } }, signal);
      },
    }, {
      name: "ffmpeg",
      label: "处理媒体",
      description: "通过宿主 fluent-ffmpeg 处理工作区媒体。steps 原样传入链式方法及 args，支持全部宿主配置方法和别名、原始 inputOptions/outputOptions、复杂滤镜、多输入、多输出、文件序列及分片。operation 默认 run，也支持 save、screenshots、concat 和能力查询。不自动重命名输出、不限制执行时长；输出目录需已存在，文件覆盖遵循原生规则。",
      promptSnippet: "使用 ffmpeg 处理本地媒体，ffprobe 查询媒体信息；按用户要求选择输出位置。",
      promptGuidelines: [
        '截帧示例：{"steps":[{"method":"input","args":["assets/input.mp4"]},{"method":"seekInput","args":[1]},{"method":"frames","args":[1]},{"method":"output","args":["assets/frame.png"]}]}。',
        'inputOptions/outputOptions 按 fluent 原生语法传参，不额外拆分空格。含空格的元数据使用 args:["-metadata","title=a b"]，不要再嵌套数组。先用 operation={"method":"availableEncoders","args":[]} 等查询实际能力，不猜测本机编码器。',
        "除非用户要求覆盖，否则使用新文件名；所有显式路径及参数、滤镜和媒体清单中引用的文件都应位于当前工作区。",
      ],
      parameters: z.toJSONSchema(processSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      execute(_id, params, signal) {
        return execute(processSchema.parse(params), signal);
      },
    }, {
      name: "detectSilence",
      label: "检测静音区间",
      description: "用 FFmpeg silencedetect 读取工作区音频/视频，返回静音区间（秒）、总静音时长与最长区间；只读，不写文件。用于自动去除停顿、检查配音是否缺失或交付前静音核验。",
      promptSnippet: "检测媒体中的静音区间；先确认阈值和最短区间，再据此建议剪辑。",
      promptGuidelines: ["结果只是检测事实；是否剪掉由用户目标与上下文决定，不自动删除片段。"],
      parameters: z.toJSONSchema(silenceSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        const { path, noiseDb, minSeconds } = silenceSchema.parse(params);
        const stderr = await analyze(path, ["-vn", "-af", `silencedetect=noise=${noiseDb}dB:d=${minSeconds}`], signal);
        const result = parseSilence(stderr);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      },
    }, {
      name: "detectScenes",
      label: "检测场景切换",
      description: "用 FFmpeg scene 分数读取工作区视频，返回场景切换时间点（秒）与数量；只读，不写文件。用于参考片拆解、自动分镜或检查剪辑点。",
      promptSnippet: "检测视频场景切换点，用于分镜、参考片拆解或检查剪辑节奏。",
      promptGuidelines: ["阈值越大切换越少；先用默认 0.3，必要时再调整并说明取舍。"],
      parameters: z.toJSONSchema(scenesSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        const { path, threshold } = scenesSchema.parse(params);
        const stderr = await analyze(path, ["-an", "-vf", `select='gt(scene,${threshold})',showinfo`], signal);
        const times = parseSceneTimes(stderr);
        const result = { times, count: times.length };
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      },
    }, {
      name: "analyzeLoudness",
      label: "测量响度",
      description: "用 FFmpeg volumedetect 读取工作区音频/视频，返回平均/峰值分贝；只读，不写文件。用于交付前响度核验与静音误判复核。",
      promptSnippet: "测量媒体平均/峰值响度，用于核对是否静音或过响。",
      promptGuidelines: ["响度不是听感质量结论；需要更严格的 LUFS 时说明当前工具只提供 volumedetect。"],
      parameters: z.toJSONSchema(loudnessSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        const { path } = loudnessSchema.parse(params);
        const stderr = await analyze(path, ["-vn", "-af", "volumedetect"], signal);
        const result = parseMeasuredLoudness(stderr);
        // ACT: 缺 mean/max 表示响度检测未知（无音轨或输出不完整）；不能返回空对象让调用方当成“静音”。
        if (!result) throw Object.assign(new Error("volumedetect 未输出完整的 mean/max 响度（文件可能没有音轨或检测失败）；响度检测未知，不能据此判断是否静音"), { code: "FFMPEG_LOUDNESS_UNKNOWN" });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      },
    }, {
      name: "extractFrames",
      label: "抽取视频帧",
      description: "按实际时间点抽帧，使用 read 查看画面。",
      promptSnippet: "按实际时间点抽帧，并用 read 查看画面。",
      promptGuidelines: [
        "检查生成结果时取含首尾的 2–4 个时间点并 read；不要凭文件名或时长判断画面。",
      ],
      parameters: z.toJSONSchema(extractFramesSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        const { path, times, outputDirectory, prefix } = extractFramesSchema.parse(params);
        const directory = outputDirectory.replace(/[\\/]+$/, "");
        if (!directory) throw new Error("输出目录不能是工作区根目录，请指定子目录");
        await context.files.readdir(directory, true).catch(() => {
          throw new Error(`输出目录不存在：${outputDirectory}，请先创建或用已有目录`);
        });
        const files: string[] = [];
        for (const [index, time] of times.entries()) {
          signal?.throwIfAborted();
          const output = `${directory}/${prefix}_${index + 1}.png`;
          await runChain({
            steps: [
              { method: "input", args: [path] },
              { method: "seekInput", args: [time] },
              { method: "frames", args: [1] },
              { method: "output", args: [output] },
            ],
            operation: { method: "run", args: [] },
          }, signal);
          files.push(output);
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ files }) }], details: { files } };
      },
    }];
  },
};

export default plugin;
