/**
 * 成片全解码技术核验：渲染进程成功不等于文件可完整解码。
 *
 * `-xerror` 让 FFmpeg 遇到坏 NAL/截断立即以非 0 退出；`-v error` 下正常文件 stderr 应为空，
 * 因此任一错误输出也视为失败。stderr 只保留有限长度，避免损坏文件把长日志读进内存。
 */

export type DecodeVerification = { ok: true } | { ok: false; message: string; exitCode?: number };

const maxStderrBytes = 8 * 1024;

export function decodeVerificationArgs(ffmpegPath: string, file: string) {
  return [ffmpegPath, "-nostdin", "-v", "error", "-xerror", "-i", file, "-f", "null", "-"];
}

async function readCapped(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total < maxStderrBytes) {
      const keep = value.subarray(0, maxStderrBytes - total);
      chunks.push(keep);
      total += keep.length;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged).trim();
}

export async function verifyFullDecode(ffmpegPath: string, file: string, signal: AbortSignal): Promise<DecodeVerification> {
  const child = Bun.spawn(decodeVerificationArgs(ffmpegPath, file), { stdout: "ignore", stderr: "pipe" });
  const abort = () => child.kill();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const stderr = await readCapped(child.stderr);
    const exitCode = await child.exited;
    signal.throwIfAborted();
    // 正常文件在 -v error 下没有输出；有输出说明解码过程中出现过错误帧。
    if (exitCode !== 0 || stderr) {
      return { ok: false, exitCode, message: stderr || `全解码退出码 ${exitCode}` };
    }
    return { ok: true };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
