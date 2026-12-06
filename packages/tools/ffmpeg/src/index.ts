import { z } from "zod";
import { chainMethods, queryMethods, runMethods } from "@easyvideogen/ffmpeg/remote";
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
      name: "extractFrames",
      label: "抽取视频帧",
      description: "按秒计时间点从工作区视频抽取 PNG 静帧，每个时间点一张，按 times 顺序命名 <prefix>_<序号>.png。输出目录必须已存在；逐张真实写文件并返回路径，失败直接报错。",
      promptSnippet: "从视频按时间点抽取静帧，用于检查画面、交界面或封面。",
      promptGuidelines: [
        "检查生成结果时用 extractFrames 取 2-4 个时间点（含首尾）的静帧，再用 read 查看图片；不要凭文件名、时长或提示词判断画面内容。",
        "不要为取帧手写 seekInput/frames/output 链；需要滤镜或转码时再用 ffmpeg。",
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
