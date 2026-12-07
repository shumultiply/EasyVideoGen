import { rename, unlink, withFileAccess } from "@easyvideogen/file";
import { basename, dirname, extname, join } from "node:path";
import { workspaceFfmpeg } from "@/utils/media/blackFrame";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";

export type AudioStripResult = {
  /** 去掉音轨后的新文件，工作区相对路径。 */
  relativePath: string;
  absolutePath: string;
  /** 原始文件保留不动，供审计与回退。 */
  originalRelativePath: string;
  originalAbsolutePath: string;
};

// ACT: 无音频合同只做容器层流复制，不重新编码视频；输出使用唯一文件名，原文件永远不被覆盖。
// 已知上限：只保留主视频流，字幕/数据/额外视角不进入交付文件；本阶段只处理视频交付。
export async function stripVideoAudio(directory: string, inputRelativePath: string, signal?: AbortSignal): Promise<AudioStripResult> {
  const input = await resolveWorkspacePath(directory, inputRelativePath);
  const extension = extname(inputRelativePath);
  const stem = basename(inputRelativePath, extension);
  const parent = dirname(inputRelativePath);
  const token = crypto.randomUUID();
  const outputRelativePath = join(parent, `${stem}-noaudio-${token}${extension}`).replaceAll("\\", "/");
  const tempRelativePath = join(parent, `.${stem}-noaudio-${token}${extension}`).replaceAll("\\", "/");
  const output = await resolveWorkspacePath(directory, outputRelativePath, true);
  const temp = await resolveWorkspacePath(directory, tempRelativePath, true);
  const factory = await workspaceFfmpeg(directory);
  if (!factory) throw Object.assign(new Error("FFmpeg 不可用，无法移除音轨"), { code: "AUDIO_STRIP_FFMPEG_UNAVAILABLE" });
  const release = lockWorkspaceFiles([output.path]);
  try {
    await withFileAccess([input.path, temp.path, output.path], "write", () => new Promise<void>((resolve, reject) => {
      let settled = false;
      let command: { kill(signal?: string): void; run(): void } | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort = () => {};
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      abort = () => {
        command?.kill("SIGKILL");
        finish(signal?.reason instanceof Error ? signal.reason : new Error("去音轨已取消"));
      };
      try {
        command = factory().input(input.path)
          .outputOptions(["-map", "0:v:0", "-c:v", "copy", "-an"])
          .output(temp.path)
          .on("end", () => finish())
          .on("error", error => finish(error));
      } catch (error) {
        finish(error);
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        command?.kill("SIGKILL");
        finish(new Error("去音轨超时"));
      }, 120_000);
      command.run();
      if (signal?.aborted) abort();
    }));
    signal?.throwIfAborted();
    await rename(temp.path, output.path);
    return {
      relativePath: outputRelativePath,
      absolutePath: output.path,
      originalRelativePath: inputRelativePath.replaceAll("\\", "/"),
      originalAbsolutePath: input.path,
    };
  } catch (error) {
    await unlink(temp.path).catch((cleanupError: NodeJS.ErrnoException) => {
      if (cleanupError.code !== "ENOENT") throw cleanupError;
    });
    throw error;
  } finally {
    release();
  }
}
