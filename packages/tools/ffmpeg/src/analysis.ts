/**
 * FFmpeg 日志解析：静音区间、场景切换点、响度。
 * 只解析 stderr 事实，不在这里做剪辑决策；阈值与后续动作由调用方/Agent 决定。
 */

export type SilenceSegment = { startSeconds: number; endSeconds: number };

export function parseSilence(stderr: string): { segments: SilenceSegment[]; totalSeconds: number; longestSeconds: number } {
  const segments: SilenceSegment[] = [];
  let start: number | undefined;
  for (const line of stderr.split("\n")) {
    const startMatch = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (startMatch) start = Number(startMatch[1]);
    const endMatch = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (endMatch && start !== undefined) {
      const end = Number(endMatch[1]);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) segments.push({ startSeconds: start, endSeconds: end });
      start = undefined;
    }
  }
  const totalSeconds = segments.reduce((total, segment) => total + segment.endSeconds - segment.startSeconds, 0);
  const longestSeconds = segments.reduce((longest, segment) => Math.max(longest, segment.endSeconds - segment.startSeconds), 0);
  return { segments, totalSeconds, longestSeconds };
}

/** showinfo 每个选中帧输出一行 pts_time；返回去重后升序的场景切换时间。 */
export function parseSceneTimes(stderr: string): number[] {
  const times = new Set<number>();
  for (const line of stderr.split("\n")) {
    const match = /pts_time:\s*([\d.]+)/.exec(line);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value)) times.add(Math.round(value * 1000) / 1000);
  }
  return [...times].sort((left, right) => left - right);
}

export function parseLoudness(stderr: string): { meanDb?: number; maxDb?: number } {
  const mean = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
  const max = /max_volume:\s*(-?[\d.]+) dB/.exec(stderr);
  return {
    ...(mean ? { meanDb: Number(mean[1]) } : {}),
    ...(max ? { maxDb: Number(max[1]) } : {}),
  };
}

/**
 * volumedetect 完整测量：mean/max 任一缺失都表示检测未完成（无音轨或输出被截断）。
 * ACT: 缺字段返回 undefined，调用方不得把它当成“静音”或“有声音”的结论。
 */
export function parseMeasuredLoudness(stderr: string): { meanDb: number; maxDb: number } | undefined {
  const { meanDb, maxDb } = parseLoudness(stderr);
  return meanDb === undefined || maxDb === undefined ? undefined : { meanDb, maxDb };
}
