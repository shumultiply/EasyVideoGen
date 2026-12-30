import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, readdir, rename, rm } from "@easyvideogen/file";
import { withDirectorCommitLock } from "@/agent/runtime/bridgeOps";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { getStatus } from "@/utils/ffmpeg";
import { verifyFullDecode } from "./decodeVerify";

/**
 * 导演逐帧序列编码：只接受宿主解析过的工作区 PNG 序列、帧数与 jobId，不接外部 argv。
 * ACT: 缺帧不启动编码、不发布结果；同一作业只允许一个编码进程，重试共用同一次结果；
 * 编码写入本次独有的临时 MP4，探测帧数并完整解码通过后才原子改名，失败时既有成片保持原样。
 */

export type DirectorFrameEncodeResult = { path: string; frameCount: number; codec: string; width?: number; height?: number };

const jobIdPattern = /^[A-Za-z0-9_-]{1,80}$/;
const nodeIdPattern = /^[A-Za-z0-9_-]{1,100}$/;

/** 按解析后的作业目录排他：同一工作区、节点与 jobId 同时只跑一个编码进程。 */
const activeEncodes = new Map<string, { signature: string; promise: Promise<DirectorFrameEncodeResult> }>();

function framePath(directory: string, index: number) {
  return join(directory, `${String(index).padStart(6, "0")}.png`);
}

function encodeError(code: string, message: string, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

async function ffmpegExecutables() {
  const status = await getStatus();
  const ffmpeg = status.tools.ffmpeg.path;
  const ffprobe = status.tools.ffprobe.path;
  if (!ffmpeg || status.tools.ffmpeg.error) throw encodeError("DIRECTOR_FFMPEG_UNAVAILABLE", "当前环境没有可用的 FFmpeg，无法编码导演帧序列", 503);
  if (!ffprobe || status.tools.ffprobe.error) throw encodeError("DIRECTOR_FFPROBE_UNAVAILABLE", "当前环境没有可用的 ffprobe，无法核对导出的帧数", 503);
  return { ffmpeg, ffprobe };
}

async function runProcess(command: string[], cwd: string) {
  const process = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  if (exitCode !== 0) throw encodeError("DIRECTOR_FRAME_ENCODE_FAILED", `FFmpeg 编码失败：${stderr.trim() || stdout.trim() || `退出码 ${exitCode}`}`);
  return { stdout, stderr };
}

async function probeFrameCount(ffprobe: string, path: string, cwd: string) {
  const { stdout } = await runProcess([ffprobe, "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames,codec_name,width,height", "-of", "json", path], cwd);
  const parsed = JSON.parse(stdout) as { streams?: { nb_read_frames?: string; codec_name?: string; width?: number; height?: number }[] };
  const stream = parsed.streams?.[0];
  const frames = Number(stream?.nb_read_frames);
  return {
    frameCount: Number.isFinite(frames) ? frames : 0,
    codec: stream?.codec_name ?? "",
    ...(stream?.width ? { width: stream.width } : {}),
    ...(stream?.height ? { height: stream.height } : {}),
  };
}

async function encodeOnce(cwd: string, directory: string, input: { nodeId: string; jobId: string; frameCount: number; fps: number; authorizePublish?: () => Promise<void> | void }): Promise<DirectorFrameEncodeResult> {
  const relativePath = `assets/${input.nodeId}/renders/${input.jobId}/result.mp4`;
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw encodeError("DIRECTOR_FRAMES_MISSING", "逐帧目录不存在，本次没有编码", 404);
    throw error;
  });
  const present = new Set(entries);
  for (let index = 0; index < input.frameCount; index += 1) {
    if (!present.has(`${String(index).padStart(6, "0")}.png`)) throw encodeError("DIRECTOR_FRAMES_MISSING", `缺少第 ${index} 帧，本次没有编码、没有发布结果`);
  }
  await mkdir(join(directory, ".."), { recursive: true });
  const { ffmpeg, ffprobe } = await ffmpegExecutables();
  // ACT: 每次编码用独有临时名，避免并发重试互相覆盖；终态只在探测与全解码都通过后由原子改名替换。
  const tempPath = join(directory, `result.${randomUUID()}.tmp.mp4`);
  const finalPath = join(directory, "result.mp4");
  try {
    await runProcess([
      ffmpeg, "-hide_banner", "-nostdin", "-y",
      "-framerate", String(input.fps), "-start_number", "0", "-i", join(directory, "%06d.png"),
      "-frames:v", String(input.frameCount), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", String(input.fps), "-movflags", "+faststart",
      tempPath,
    ], cwd);
    const probe = await probeFrameCount(ffprobe, tempPath, cwd);
    if (probe.frameCount !== input.frameCount) throw encodeError("DIRECTOR_FRAME_COUNT_MISMATCH", `编码结果帧数 ${probe.frameCount} 与输入 ${input.frameCount} 不一致，本次没有发布`);
    const decode = await verifyFullDecode(ffmpeg, tempPath, new AbortController().signal);
    if (!decode.ok) throw encodeError("DIRECTOR_FRAME_DECODE_FAILED", `编码结果无法完整解码，本次没有发布：${decode.message.slice(0, 200)}`);
    // ACT: 最终改名与人工接管共用同一提交临界区：改名之前再核一次会话/凭据/执行代次/接管代次，
    // 接管先落账则旧任务在这里被拒，只清理临时成片，不覆盖既有成片。
    await withDirectorCommitLock(cwd, async () => {
      await input.authorizePublish?.();
      await rename(tempPath, finalPath);
    });
    return { path: relativePath, frameCount: probe.frameCount, codec: probe.codec, ...(probe.width ? { width: probe.width } : {}), ...(probe.height ? { height: probe.height } : {}) };
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

export async function encodeDirectorFrameSequence(cwd: string, input: {
  nodeId: string;
  jobId: string;
  frameCount: number;
  fps?: number;
  /** 发布前复核：在最终改名前的提交临界区内执行，拒绝时不发布新成片。 */
  authorizePublish?: () => Promise<void> | void;
}): Promise<DirectorFrameEncodeResult> {
  if (!nodeIdPattern.test(input.nodeId)) throw encodeError("DIRECTOR_FRAME_PATH_INVALID", "节点 ID 无效，本次编码没有启动", 400);
  if (!jobIdPattern.test(input.jobId)) throw encodeError("DIRECTOR_FRAME_PATH_INVALID", "作业 ID 无效，本次编码没有启动", 400);
  if (!Number.isSafeInteger(input.frameCount) || input.frameCount < 1 || input.frameCount > 9000) throw encodeError("DIRECTOR_FRAME_COUNT_INVALID", "帧数必须是 1 到 9000 的整数", 400);
  const fps = input.fps ?? 30;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 120) throw encodeError("DIRECTOR_FRAME_FPS_INVALID", "帧率无效，本次编码没有启动", 400);

  const { path: directory } = await resolveWorkspacePath(cwd, `assets/${input.nodeId}/renders/${input.jobId}`, true);
  // ACT: 以解析后的作业目录为排他键；参数相同的并发重试合并到同一次编码，参数不同则明确拒绝，不启动第二个进程。
  const signature = `${input.frameCount}\0${fps}`;
  const active = activeEncodes.get(directory);
  if (active) {
    if (active.signature !== signature) throw encodeError("DIRECTOR_FRAME_ENCODE_BUSY", "同一作业正在以不同参数编码，本次没有启动", 409);
    return active.promise;
  }
  const entry = { signature, promise: encodeOnce(cwd, directory, { nodeId: input.nodeId, jobId: input.jobId, frameCount: input.frameCount, fps, ...(input.authorizePublish ? { authorizePublish: input.authorizePublish } : {}) }) };
  activeEncodes.set(directory, entry);
  try {
    return await entry.promise;
  } finally {
    if (activeEncodes.get(directory) === entry) activeEncodes.delete(directory);
  }
}

export { framePath as directorFrameFilePath };
